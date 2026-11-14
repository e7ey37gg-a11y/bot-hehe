import WebSocket from 'ws';

const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) discord/1.0.9168 Chrome/128.0.6613.186 Electron/32.2.2 Safari/537.36";

class DiscordViewerBot {
    constructor(userId, token, label) {
        this.userId = userId;
        this.token = token;
        this.label = label;
        this.ws = null;
        this.seq = null;
        this.username = "Unknown";
        this.guilds = new Map();
        this.running = false;
        this.heartbeatInterval = null;
        
        // Trạng thái voice & stream để auto-rejoin và tracking live mới
        this.roomId = null;
        this.guildId = null;
        this.streamerId = null;
        this.rejoinInterval = null;
        this.streamRefreshInterval = null;
    }

    start() {
        this.running = true;
        this._connect();
    }

    stop() {
        this.running = false;
        this._cleanupTimers();
        if (this.ws) {
            try { this.ws.terminate(); } catch (e) {}
            this.ws = null;
        }
    }

    _connect() {
        if (!this.running) return;

        const options = {
            headers: { 
                "User-Agent": USER_AGENT, 
                "Origin": "https://discord.com" 
            }
        };

        this.ws = new WebSocket("wss://gateway.discord.gg/?v=10&encoding=json", options);

        this.ws.on('open', () => {});

        this.ws.on('message', (data) => {
            let msg;
            try { msg = JSON.parse(data.toString()); } catch (e) { return; }
            const { op, t, s, d } = msg;
            if (s !== null && s !== undefined) this.seq = s;

            if (op === 10) {
                this._startHeartbeat(d.heartbeat_interval || 41250);
                this._sendIdentify();
            } else if (op === 0) {
                if (t === "READY") {
                    this.username = d.user?.username || "Active";
                    this.guilds = new Map();
                    if (d.guilds) {
                        d.guilds.forEach(g => {
                            const channelsMap = new Map();
                            if (g.channels) g.channels.forEach(c => channelsMap.set(c.id, c));
                            const voiceStatesMap = new Map();
                            if (d.voice_states) {
                                d.voice_states.forEach(vs => {
                                    voiceStatesMap.set(vs.user_id, { userId: vs.user_id, channelId: vs.channel_id });
                                });
                            }
                            this.guilds.set(g.id, { 
                                id: g.id, 
                                name: g.name || (g.properties ? g.properties.name : null) || `Server ${g.id}`, 
                                channels: channelsMap, 
                                voiceStates: voiceStatesMap 
                            });
                        });
                    }
                } else if (t === "GUILD_CREATE") {
                    if (!this.guilds) this.guilds = new Map();
                    const channelsMap = new Map();
                    if (d.channels) d.channels.forEach(c => channelsMap.set(c.id, c));
                    const voiceStatesMap = new Map();
                    if (d.voice_states) {
                        d.voice_states.forEach(vs => {
                            voiceStatesMap.set(vs.user_id, { userId: vs.user_id, channelId: vs.channel_id });
                        });
                    }
                    this.guilds.set(d.id, { 
                        id: d.id, 
                        name: d.name || `Server ${d.id}`, 
                        channels: channelsMap, 
                        voiceStates: voiceStatesMap 
                    });
                } else if (t === "VOICE_STATE_UPDATE") {
                    if (this.guilds && this.guilds.has(d.guild_id)) {
                        const guild = this.guilds.get(d.guild_id);
                        if (guild) {
                            if (!guild.voiceStates) guild.voiceStates = new Map();
                            if (d.channel_id) {
                                guild.voiceStates.set(d.user_id, { userId: d.user_id, channelId: d.channel_id });
                            } else {
                                guild.voiceStates.delete(d.user_id);
                            }
                        }
                    }
                } else if (t === "CHANNEL_CREATE" || t === "CHANNEL_UPDATE") {
                    if (this.guilds && this.guilds.has(d.guild_id)) {
                        const guild = this.guilds.get(d.guild_id);
                        if (guild && guild.channels) {
                            guild.channels.set(d.id, d);
                        }
                    }
                } 
                // Tự động bắt sự kiện khi streamer bật lại live (STREAM_CREATE)
                else if (t === "STREAM_CREATE") {
                    if (d && d.guild_id === this.guildId && d.channel_id === this.roomId) {
                        if (this.streamerId && d.stream_key && d.stream_key.includes(this.streamerId)) {
                            setTimeout(() => {
                                if (this.ws && this.ws.readyState === WebSocket.OPEN) {
                                    this._sendJson({
                                        op: 20,
                                        d: { stream_key: d.stream_key }
                                    });
                                }
                            }, 1000);
                        }
                    }
                }
            }
        });

        // Tự động kết nối lại socket khi mất mạng
        this.ws.on('close', (code) => {
            this._cleanupTimers();
            
            if (this.running && code !== 4004) {
                setTimeout(() => {
                    this._connect();
                    if (this.guildId && this.roomId) {
                        setTimeout(() => {
                            this.triggerView(this.guildId, this.roomId, this.streamerId);
                        }, 5000);
                    }
                }, 8000);
            }
        });

        this.ws.on('error', () => {});
    }

    triggerView(guildId, roomId, streamerId) {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;

        this.guildId = guildId;
        this.roomId = roomId;
        this.streamerId = streamerId;

        // 1. Gửi lệnh vào kênh voice (Mở mic/tai nghe bình thường: self_mute = false, self_deaf = false)
        this._sendJson({
            op: 4,
            d: {
                guild_id: this.guildId,
                channel_id: this.roomId,
                self_mute: false,
                self_deaf: false,
                self_video: false
            }
        });

        // 2. Gửi lệnh xem stream (op: 20)
        if (this.streamerId) {
            setTimeout(() => {
                if (this.ws && this.ws.readyState === WebSocket.OPEN) {
                    this._sendJson({
                        op: 20,
                        d: { stream_key: `guild:${this.guildId}:${this.roomId}:${this.streamerId}` }
                    });
                }
            }, 3000);
        }

        // 3. Vòng lặp duy trì vị trí voice (Keep-Alive Voice) mỗi 60 giây
        if (this.rejoinInterval) clearInterval(this.rejoinInterval);
        this.rejoinInterval = setInterval(() => {
            if (this.ws && this.ws.readyState === WebSocket.OPEN && this.guildId && this.roomId) {
                this._sendJson({
                    op: 4,
                    d: {
                        guild_id: this.guildId,
                        channel_id: this.roomId,
                        self_mute: false,
                        self_deaf: false,
                        self_video: false
                    }
                });
            }
        }, 60000);

        // 4. CHỐNG DIE VIEW: Vòng lặp tự động làm mới luồng xem live (Stream Refresh) mỗi 4 phút
        if (this.streamRefreshInterval) clearInterval(this.streamRefreshInterval);
        this.streamRefreshInterval = setInterval(() => {
            if (this.ws && this.ws.readyState === WebSocket.OPEN && this.guildId && this.roomId && this.streamerId) {
                this._sendJson({
                    op: 4,
                    d: {
                        guild_id: this.guildId,
                        channel_id: this.roomId,
                        self_mute: false,
                        self_deaf: false,
                        self_video: false
                    }
                });
                setTimeout(() => {
                    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
                        this._sendJson({
                            op: 20,
                            d: { stream_key: `guild:${this.guildId}:${this.roomId}:${this.streamerId}` }
                        });
                    }
                }, 1500);
            }
        }, 240000);

        return true;
    }

    _sendIdentify() {
        this._sendJson({
            op: 2,
            d: {
                token: this.token,
                capabilities: 16381,
                properties: { os: "Windows", browser: "Discord Client", release_channel: "stable", client_version: "1.0.9168", os_version: "10.0.22631", os_arch: "x64", app_arch: "x64", system_locale: "en-US", browser_user_agent: USER_AGENT, browser_version: "32.2.2", client_build_number: 343349, native_build_number: 53915 },
                presence: { status: "online", since: 0, activities: [], afk: false },
                compress: false,
                client_state: { guild_versions: {}, highest_last_message_id: "0", read_state_version: 0, user_guild_settings_version: -1, user_settings_version: -1, private_channels_version: "0", api_code_version: 0 }
            }
        });
    }

    _startHeartbeat(interval) {
        if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
        this.heartbeatInterval = setInterval(() => {
            if (this.ws && this.ws.readyState === WebSocket.OPEN) {
                this._sendJson({ op: 1, d: this.seq });
            } else {
                try { this.ws.terminate(); } catch (e) {}
            }
        }, interval);
    }

    _sendJson(data) {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify(data));
        }
    }

    _cleanupTimers() {
        if (this.heartbeatInterval) {
            clearInterval(this.heartbeatInterval);
            this.heartbeatInterval = null;
        }
        if (this.rejoinInterval) {
            clearInterval(this.rejoinInterval);
            this.rejoinInterval = null;
        }
        if (this.streamRefreshInterval) {
            clearInterval(this.streamRefreshInterval);
            this.streamRefreshInterval = null;
        }
    }
}

let activeViewerInstances = [];

export function initializeViewers(tokensList) {
    activeViewerInstances.length = 0;
    const newInstances = tokensList.map((item, idx) => {
        const bot = new DiscordViewerBot(item.userId, item.token, `Viewer-${idx + 1}`);
        bot.start();
        return bot;
    });
    activeViewerInstances.push(...newInstances);
    return activeViewerInstances;
}

export function addSingleViewer(userId, fullToken) {
    const bot = new DiscordViewerBot(userId, fullToken, `Viewer-${activeViewerInstances.length + 1}`);
    bot.start();
    activeViewerInstances.push(bot);
    return bot;
}

export function removeViewerInstance(userId) {
    const index = activeViewerInstances.findIndex(v => v.userId === userId);
    if (index !== -1) {
        activeViewerInstances[index].stop();
        activeViewerInstances.splice(index, 1);
        return true;
    }
    return false;
}

export { activeViewerInstances };
