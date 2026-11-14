import 'dotenv/config';
import http from 'http';
import https from 'https';
import { 
    Client, GatewayIntentBits, REST, Routes, SlashCommandBuilder, 
    EmbedBuilder, ActionRowBuilder, 
    ButtonBuilder, ButtonStyle, ModalBuilder, TextInputBuilder, TextInputStyle,
    StringSelectMenuBuilder, StringSelectMenuOptionBuilder
} from 'discord.js';
import { addSingleViewer, activeViewerInstances, removeViewerInstance } from './view.js';

const GITHUB_TOKEN = process.env.GITHUB_TOKEN;
const MAIN_BOT_TOKEN = process.env.BOT_TOKEN;
const PORT = process.env.PORT || 8080;
const EXTERNAL_URL = process.env.RENDER_EXTERNAL_URL;

// ==================== HTTP KEEP-ALIVE SERVER (RENDER) ====================
http.createServer((req, res) => {
    if (req.url === '/health' || req.url === '/') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'alive', uptime: process.uptime() }));
    } else {
        res.writeHead(404);
        res.end('Not Found');
    }
}).listen(PORT, () => {
    console.log(`[HTTP] Keep-alive server đã chạy trên cổng ${PORT}`);
});

if (EXTERNAL_URL) {
    console.log(`[+] Phát hiện URL công khai trên Render: ${EXTERNAL_URL}`);
}

setInterval(() => {
    http.get(`http://127.0.0.1:${PORT}/health`, () => {}).on('error', () => {});
    if (EXTERNAL_URL) {
        https.get(`${EXTERNAL_URL}/health`, () => {}).on('error', () => {});
    }
}, 180000);


// ==================== UTILS & GITHUB ====================
const loggedInUsers = new Map();
const userSessions = new Map();

function extractUserIdFromToken(token) {
    try {
        const parts = token.split('.');
        if (parts.length < 2) return null;
        const decoded = Buffer.from(parts[0], 'base64').toString('utf8');
        return /^\d+$/.test(decoded) ? decoded : null;
    } catch (e) {
        return null;
    }
}

function splitToken(token) {
    const cleanToken = token.trim();
    const halfLen = Math.floor(cleanToken.length / 2);
    return {
        dau: cleanToken.slice(0, halfLen),
        duoi: cleanToken.slice(halfLen)
    };
}

function githubRequest(pathUrl, method = 'GET', data = null) {
    return new Promise((resolve) => {
        if (!GITHUB_TOKEN) return resolve({ success: false, status: 401 });
        const options = {
            hostname: 'api.github.com',
            path: pathUrl,
            method: method,
            headers: {
                'User-Agent': 'NodeJS-AutoRepo-App',
                'Authorization': `token ${GITHUB_TOKEN}`,
                'Accept': 'application/vnd.github.v3+json',
                'Content-Type': 'application/json'
            }
        };
        const req = https.request(options, (res) => {
            let resData = '';
            res.on('data', chunk => resData += chunk);
            res.on('end', () => {
                if (res.statusCode >= 200 && res.statusCode < 300) {
                    try { resolve({ success: true, status: res.statusCode, data: resData ? JSON.parse(resData) : null }); }
                    catch (e) { resolve({ success: true, status: res.statusCode, data: resData }); }
                } else resolve({ success: false, status: res.statusCode, data: resData });
            });
        });
        req.on('error', () => resolve({ success: false, status: 500 }));
        if (data) req.write(JSON.stringify(data));
        req.end();
    });
}

async function getGithubUsername() {
    const userRes = await githubRequest('/user');
    if (!userRes.success) return null;
    return userRes.data.login;
}

async function createPrivateRepository(repoName) {
    const username = await getGithubUsername();
    if (!username) return false;

    const checkRes = await githubRequest(`/repos/${username}/${repoName}`);
    if (checkRes.success) return true;

    const createRes = await githubRequest('/user/repos', 'POST', { 
        name: repoName, 
        private: true, 
        auto_init: true 
    });
    return createRes.success;
}

async function fetchGithubFile(owner, repoName, filename) {
    if (!owner) return null;
    const res = await githubRequest(`/repos/${owner}/${repoName}/contents/${filename}`);
    if (res.success && res.data) {
        const content = Buffer.from(res.data.content, 'base64').toString('utf8');
        return { content: JSON.parse(content), sha: res.data.sha };
    }
    return null;
}

async function updateGithubFile(owner, repoName, filename, jsonContent, sha = null) {
    if (!owner) return false;
    const contentEncoded = Buffer.from(JSON.stringify(jsonContent, null, 2)).toString('base64');
    return (await githubRequest(`/repos/${owner}/${repoName}/contents/${filename}`, 'PUT', { message: `Update ${filename}`, content: contentEncoded, sha: sha || undefined })).success;
}

async function processAndSaveTokens(userId, tokensList) {
    const owner = await getGithubUsername();
    const userInfo = loggedInUsers.get(userId);
    if (!userInfo) return { success: false, message: "🔒 Bạn chưa đăng nhập (`/dn`)!" };

    let fileDau = await fetchGithubFile(owner, userInfo.repoName, 'tokendau.json');
    let fileDuoi = await fetchGithubFile(owner, userInfo.repoName, 'tokenduoi.json');
    let dataDau = fileDau ? fileDau.content : {};
    let dataDuoi = fileDuoi ? fileDuoi.content : {};

    let successCount = 0;

    for (const rawToken of tokensList) {
        const extractedUserId = extractUserIdFromToken(rawToken);
        if (extractedUserId) {
            const { dau, duoi } = splitToken(rawToken);
            dataDau[extractedUserId] = { token: dau, auto: true };
            dataDuoi[extractedUserId] = { token: duoi, auto: true };
            
            const exists = activeViewerInstances.some(v => v.userId === extractedUserId);
            if (!exists) {
                addSingleViewer(extractedUserId, rawToken);
            }
            successCount++;
        }
    }

    await updateGithubFile(owner, userInfo.repoName, 'tokendau.json', dataDau, fileDau?.sha);
    let updatedFileDau = await fetchGithubFile(owner, userInfo.repoName, 'tokendau.json');
    await updateGithubFile(owner, userInfo.repoName, 'tokenduoi.json', dataDuoi, fileDuoi?.sha || updatedFileDau?.sha);

    return { 
        success: true, 
        message: `✅ **Thêm thành công!** Đã nạp **${successCount} / ${tokensList.length}** token vào hệ thống & repo \`${userInfo.repoName}\`.` 
    };
}

async function loadTokensForUser(owner, repoName) {
    let fileDau = await fetchGithubFile(owner, repoName, 'tokendau.json');
    let fileDuoi = await fetchGithubFile(owner, repoName, 'tokenduoi.json');

    if (!fileDau || !fileDuoi) return [];

    let dataDau = fileDau.content;
    let dataDuoi = fileDuoi.content;

    let tokensList = [];
    for (const userId of Object.keys(dataDau)) {
        const p1 = dataDau[userId]?.token || "";
        const p2 = dataDuoi[userId]?.token || "";
        if (p1 && p2) {
            tokensList.push({ userId, token: `${p1.trim()}${p2.trim()}` });
        }
    }
    
    tokensList.forEach((item) => {
        const exists = activeViewerInstances.some(v => v.userId === item.userId);
        if (!exists) {
            addSingleViewer(item.userId, item.token);
        }
    });

    return tokensList;
}

(async () => {
    try {
        const owner = await getGithubUsername();
        if (!MAIN_BOT_TOKEN) return;

        const commands = [
            new SlashCommandBuilder().setName('jct').setDescription('Kiểm tra trạng thái tài khoản viewer (Yêu cầu đăng nhập)'),
            new SlashCommandBuilder().setName('dk').setDescription('Tạo repository riêng tư và đăng ký tài khoản mới'),
            new SlashCommandBuilder().setName('dn').setDescription('Đăng nhập bằng tài khoản đã đăng ký'),
            new SlashCommandBuilder().setName('add').setDescription('Thêm token viewer mới (Yêu cầu đăng nhập)')
                .addStringOption(opt => opt.setName('token').setDescription('Token tài khoản Discord').setRequired(true)),
            new SlashCommandBuilder().setName('xx').setDescription('Xóa token tài khoản viewer theo ID (Yêu cầu đăng nhập)')
                .addStringOption(opt => opt.setName('id').setDescription('User ID của tài khoản cần xóa').setRequired(true)),
            new SlashCommandBuilder().setName('view').setDescription('Menu điều khiển viewer tương tác nút bấm (Yêu cầu đăng nhập)')
        ].map(c => c.toJSON());

        const controllerBot = new Client({
            intents: [
                GatewayIntentBits.Guilds, 
                GatewayIntentBits.GuildMessages,
                GatewayIntentBits.MessageContent
            ]
        });

        controllerBot.on('clientReady', async () => {
            console.log(`[BOT MAIN] Bot điều khiển online: ${controllerBot.user.tag}`);
            const rest = new REST({ version: '10' }).setToken(MAIN_BOT_TOKEN);
            await rest.put(Routes.applicationCommands(controllerBot.user.id), { body: commands });
        });

        // ==================== LẮNG NGHE TIN NHẮN THƯỜNG (jaddt + file/text) ====================
        controllerBot.on('messageCreate', async (message) => {
            if (message.author.bot) return;

            const content = message.content.trim();

            if (content.toLowerCase().startsWith('jaddt')) {
                if (!loggedInUsers.has(message.author.id)) {
                    return message.reply("🔒 **Bạn chưa đăng nhập!** Vui lòng dùng lệnh `/dn` trước.");
                }

                let tokensToProcess = [];

                const textAfterCmd = content.slice(5).trim().replace(/^["']|["']$/g, '');
                if (textAfterCmd) {
                    tokensToProcess.push(textAfterCmd);
                }

                if (message.attachments.size > 0) {
                    for (const [, attachment] of message.attachments) {
                        try {
                            const res = await fetch(attachment.url);
                            const fileText = await res.text();
                            const lines = fileText.split(/\r?\n/);
                            lines.forEach(line => {
                                const cleaned = line.trim().replace(/^["']|["']$/g, '').replace(/,$/, '').trim();
                                if (cleaned && !cleaned.startsWith('#')) {
                                    tokensToProcess.push(cleaned);
                                }
                            });
                        } catch (e) {}
                    }
                }

                if (tokensToProcess.length === 0) {
                    return message.reply("❌ Vui lòng dán token sau chữ `jaddt` hoặc đính kèm file `.txt` chứa token hợp lệ!");
                }

                const statusMsg = await message.reply("⏳ Đang xử lý và đồng bộ token lên GitHub...");
                const result = await processAndSaveTokens(message.author.id, tokensToProcess);
                return statusMsg.edit(result.message);
            }
        });

        // ==================== INTERACTION & SLASH COMMANDS ====================
        controllerBot.on('interactionCreate', async (interaction) => {
            if (interaction.isChatInputCommand() && interaction.commandName === 'dk') {
                const modal = new ModalBuilder()
                    .setCustomId('modal_dang_ky')
                    .setTitle('Đăng Ký & Tạo Repository Riêng Tư');

                const inputName = new TextInputBuilder()
                    .setCustomId('register_name')
                    .setLabel('Tên tài khoản (Name)')
                    .setStyle(TextInputStyle.Short)
                    .setPlaceholder('Nhập tên (VD: tmz00)...')
                    .setRequired(true);

                const inputPass = new TextInputBuilder()
                    .setCustomId('register_pass')
                    .setLabel('Mật khẩu (Password)')
                    .setStyle(TextInputStyle.Short)
                    .setPlaceholder('Nhập mật khẩu...')
                    .setRequired(true);

                modal.addComponents(
                    new ActionRowBuilder().addComponents(inputName),
                    new ActionRowBuilder().addComponents(inputPass)
                );
                return await interaction.showModal(modal);
            }

            if (interaction.isModalSubmit() && interaction.customId === 'modal_dang_ky') {
                const accName = interaction.fields.getTextInputValue('register_name').trim();
                const accPass = interaction.fields.getTextInputValue('register_pass').trim();

                await interaction.deferReply({ flags: 64 });

                const repoName = `discord-tokens-storage-${accName}`;
                const created = await createPrivateRepository(repoName);

                if (!created) {
                    return interaction.editReply(`❌ Không thể tạo Repository riêng tư \`${repoName}\` trên GitHub.`);
                }

                const accountInfo = { name: accName, password: accPass, createdAt: new Date().toISOString() };
                let existingFile = await fetchGithubFile(owner, repoName, 'account.json');
                await updateGithubFile(owner, repoName, 'account.json', accountInfo, existingFile?.sha);

                return interaction.editReply(`✅ **Đăng ký thành công!** Đã tạo Repository **riêng tư**: \`${repoName}\` trên GitHub.`);
            }

            if (interaction.isChatInputCommand() && interaction.commandName === 'dn') {
                const modal = new ModalBuilder()
                    .setCustomId('modal_dang_nhap')
                    .setTitle('Đăng Nhập Tài Khoản');

                const inputName = new TextInputBuilder()
                    .setCustomId('login_name')
                    .setLabel('Tên tài khoản (Name)')
                    .setStyle(TextInputStyle.Short)
                    .setPlaceholder('Nhập tên tài khoản...')
                    .setRequired(true);

                const inputPass = new TextInputBuilder()
                    .setCustomId('login_pass')
                    .setLabel('Mật khẩu (Password)')
                    .setStyle(TextInputStyle.Short)
                    .setPlaceholder('Nhập mật khẩu...')
                    .setRequired(true);

                modal.addComponents(
                    new ActionRowBuilder().addComponents(inputName),
                    new ActionRowBuilder().addComponents(inputPass)
                );
                return await interaction.showModal(modal);
            }

            if (interaction.isModalSubmit() && interaction.customId === 'modal_dang_nhap') {
                const accName = interaction.fields.getTextInputValue('login_name').trim();
                const accPass = interaction.fields.getTextInputValue('login_pass').trim();

                await interaction.deferReply({ flags: 64 });

                const repoName = `discord-tokens-storage-${accName}`;
                let existingFile = await fetchGithubFile(owner, repoName, 'account.json');

                if (!existingFile || !existingFile.content) {
                    return interaction.editReply(`❌ Không tìm thấy Repository riêng tư \`${repoName}\` trên GitHub! Hãy dùng lệnh \`/dk\` trước.`);
                }

                const accountInfo = existingFile.content;
                if (accountInfo.password !== accPass) {
                    return interaction.editReply(`❌ Mật khẩu không chính xác cho tài khoản \`${accName}\`!`);
                }

                const userTokens = await loadTokensForUser(owner, repoName);

                loggedInUsers.set(interaction.user.id, {
                    accountName: accName,
                    repoName: repoName
                });

                return interaction.editReply(`✅ **Đăng nhập thành công!** Đã liên kết repo \`${repoName}\` và nạp thành công **${userTokens.length}** tài khoản viewer.`);
            }

            // Kiểm tra đăng nhập cho các lệnh yêu cầu
            if (interaction.isChatInputCommand() && ['add', 'view', 'xx', 'jct'].includes(interaction.commandName)) {
                if (!loggedInUsers.has(interaction.user.id)) {
                    return interaction.reply({ 
                        content: `🔒 **Bạn chưa đăng nhập!** Vui lòng sử dụng lệnh \`/dn\` trước.`, 
                        flags: 64 
                    });
                }
            }

            // ==================== LỆNH /jct (KIỂM TRA TRẠNG THÁI VIEWER) ====================
            if (interaction.isChatInputCommand() && interaction.commandName === 'jct') {
                if (activeViewerInstances.length === 0) {
                    return interaction.reply({ content: "❌ Không có tài khoản viewer nào đang hoạt động trong hệ thống!", flags: 64 });
                }

                let liveCount = 0;
                let listDesc = "";
                activeViewerInstances.forEach((bot, idx) => {
                    const isAlive = bot.ws && bot.ws.readyState === 1;
                    if (isAlive) liveCount++;
                    // Hiển thị tên tài khoản (bot.username) kèm ID
                    listDesc += `\`${idx + 1}\`. **${bot.username}** (\`${bot.userId}\`) — ${isAlive ? '🟢 **Đang hoạt động (Sống)**' : '🔴 **Mất kết nối (Die)**'}\n`;
                });

                const embed = new EmbedBuilder()
                    .setTitle("📊 TRẠNG THÁI TÀI KHOẢN VIEWER")
                    .setDescription(`Tổng số: **${activeViewerInstances.length}** tài khoản\n` +
                                    `Đang hoạt động: **${liveCount}**\n\n` +
                                    `${listDesc}`)
                    .setColor(0x57F287)
                    .setTimestamp();

                return interaction.reply({ embeds: [embed], flags: 64 });
            }

            // ==================== LỆNH /xx XÓA TOKEN ====================
            if (interaction.isChatInputCommand() && interaction.commandName === 'xx') {
                const targetId = interaction.options.getString('id').trim();
                const userInfo = loggedInUsers.get(interaction.user.id);

                await interaction.deferReply({ flags: 64 });

                let fileDau = await fetchGithubFile(owner, userInfo.repoName, 'tokendau.json');
                let fileDuoi = await fetchGithubFile(owner, userInfo.repoName, 'tokenduoi.json');

                if (!fileDau || !fileDuoi) {
                    return interaction.editReply(`❌ Không tìm thấy dữ liệu token trên GitHub.`);
                }

                let dataDau = fileDau.content;
                let dataDuoi = fileDuoi.content;

                let found = false;
                if (dataDau[targetId]) {
                    delete dataDau[targetId];
                    found = true;
                }
                if (dataDuoi[targetId]) {
                    delete dataDuoi[targetId];
                    found = true;
                }

                if (!found) {
                    return interaction.editReply(`❌ Không tìm thấy tài khoản với ID: \`${targetId}\` trong cơ sở dữ liệu của bạn.`);
                }

                await updateGithubFile(owner, userInfo.repoName, 'tokendau.json', dataDau, fileDau.sha);
                let updatedFileDau = await fetchGithubFile(owner, userInfo.repoName, 'tokendau.json');
                await updateGithubFile(owner, userInfo.repoName, 'tokenduoi.json', dataDuoi, fileDuoi.sha || updatedFileDau?.sha);

                removeViewerInstance(targetId);

                return interaction.editReply(`✅ **Đã xóa thành công** tài khoản viewer có ID: \`${targetId}\` khỏi hệ thống và GitHub.`);
            }

            if (interaction.isChatInputCommand() && interaction.commandName === 'view') {
                if (activeViewerInstances.length === 0) {
                    return interaction.reply({ content: "❌ Không tìm thấy tài khoản viewer nào trong hệ thống!", flags: 64 });
                }

                let listStr = "";
                activeViewerInstances.forEach((bot, i) => {
                    const isLive = bot.ws && bot.ws.readyState === 1;
                    // Hiển thị tên tài khoản (bot.username) kèm ID trong menu chọn
                    listStr += `\`${i + 1}\` • **${bot.username}** (\`${bot.userId}\`) — ${isLive ? '✅ Sống' : '❌ Die'}\n`;
                });

                const embedViewers = new EmbedBuilder()
                    .setTitle("DANH SÁCH TÀI KHOẢN VIEWER")
                    .setThumbnail(interaction.user.displayAvatarURL())
                    .setDescription(
                        `${listStr}\n` +
                        `📌 **HƯỚNG DẪN:**\n` +
                        `> Nhấn vào nút **"Chọn tài khoản"** bên dưới để dùng.`
                    )
                    .setColor(0x7289DA);

                const btnSelectViewers = new ButtonBuilder()
                    .setCustomId('btn_select_viewers')
                    .setLabel('Chọn tài khoản')
                    .setEmoji('🔢')
                    .setStyle(ButtonStyle.Primary);

                const row = new ActionRowBuilder().addComponents(btnSelectViewers);

                return interaction.reply({ embeds: [embedViewers], components: [row], flags: 64 });
            }

            if (interaction.isButton() && interaction.customId === 'btn_select_viewers') {
                const modal = new ModalBuilder()
                    .setCustomId('modal_select_viewers')
                    .setTitle('Chọn Tài Khoản Viewer');
                const input = new TextInputBuilder()
                    .setCustomId('viewers_input')
                    .setLabel('Nhập số (VD: all, all-3, 1+2)')
                    .setStyle(TextInputStyle.Short)
                    .setPlaceholder('Nhập all hoặc 1+2...')
                    .setRequired(true);
                modal.addComponents(new ActionRowBuilder().addComponents(input));
                return await interaction.showModal(modal);
            }

            if (interaction.isModalSubmit() && interaction.customId === 'modal_select_viewers') {
                const inputVal = interaction.fields.getTextInputValue('viewers_input').trim().toLowerCase();
                let selectedIndices = [];

                if (inputVal.startsWith('all')) {
                    let activeIndices = [];
                    activeViewerInstances.forEach((bot, idx) => {
                        if (bot.ws && bot.ws.readyState === 1) {
                            activeIndices.push(idx);
                        }
                    });
                    
                    if (activeIndices.length === 0) {
                        activeIndices = activeViewerInstances.map((_, idx) => idx);
                    }

                    const excludePart = inputVal.replace('all', '').trim();
                    if (excludePart.startsWith('-')) {
                        const excludeStr = excludePart.slice(1).trim();
                        const excludedIndices = excludeStr.split('+').map(s => parseInt(s.trim()) - 1).filter(n => !isNaN(n));
                        selectedIndices = activeIndices.filter(idx => !excludedIndices.includes(idx));
                    } else {
                        selectedIndices = activeIndices;
                    }
                } else {
                    const parts = inputVal.split('+').map(s => parseInt(s.trim())).filter(n => !isNaN(n));
                    selectedIndices = parts.map(p => p - 1);
                }

                const selectedViewers = selectedIndices.map(idx => activeViewerInstances[idx]).filter(Boolean);

                if (selectedViewers.length === 0) {
                    return interaction.reply({ content: "❌ Cú pháp chọn tài khoản không hợp lệ!", flags: 64 });
                }

                userSessions.set(interaction.user.id, { selectedViewers });

                const embedServer = new EmbedBuilder()
                    .setTitle("CHỌN SERVER")
                    .setThumbnail(interaction.user.displayAvatarURL())
                    .setDescription(`Đã chọn **${selectedViewers.length}** viewer! Chọn server bên dưới:`)
                    .setColor(0x5865F2);

                let serverOptions = [];
                const primaryViewer = selectedViewers[0];
                if (primaryViewer && primaryViewer.guilds && primaryViewer.guilds.size > 0) {
                    serverOptions = Array.from(primaryViewer.guilds.values()).slice(0, 24).map(g => {
                        const guildName = (g.name && g.name.trim() !== "") ? g.name.slice(0, 100) : `Server (${g.id})`;
                        return new StringSelectMenuOptionBuilder().setLabel(guildName).setDescription(`ID: ${g.id}`).setValue(g.id);
                    });
                }

                serverOptions.push(new StringSelectMenuOptionBuilder().setLabel('✏️ Nhập ID server thủ công').setValue('manual_server_input'));

                const selectServer = new StringSelectMenuBuilder().setCustomId('select_server_dropdown').setPlaceholder('Chọn server...').addOptions(serverOptions);
                const btnInputServer = new ButtonBuilder().setCustomId('btn_input_server').setLabel('Nhập ID máy chủ').setStyle(ButtonStyle.Secondary);

                return interaction.reply({ embeds: [embedServer], components: [new ActionRowBuilder().addComponents(selectServer), new ActionRowBuilder().addComponents(btnInputServer)], flags: 64 });
            }

            if (interaction.isButton() && interaction.customId === 'btn_input_server') {
                const modal = new ModalBuilder()
                    .setCustomId('modal_server_id')
                    .setTitle('Nhập ID Máy Chủ Discord');

                const input = new TextInputBuilder()
                    .setCustomId('server_id_input')
                    .setLabel('Dán Guild ID máy chủ vào đây')
                    .setStyle(TextInputStyle.Short)
                    .setPlaceholder('Ví dụ: 1343934186448359436')
                    .setRequired(true);

                modal.addComponents(new ActionRowBuilder().addComponents(input));
                return await interaction.showModal(modal);
            }

            if (interaction.isStringSelectMenu() && interaction.customId === 'select_server_dropdown') {
                const serverId = interaction.values[0];
                if (serverId === 'manual_server_input') {
                    const modal = new ModalBuilder().setCustomId('modal_server_id').setTitle('Nhập ID Máy Chủ Discord');
                    const input = new TextInputBuilder().setCustomId('server_id_input').setLabel('Guild ID').setStyle(TextInputStyle.Short).setRequired(true);
                    modal.addComponents(new ActionRowBuilder().addComponents(input));
                    return await interaction.showModal(modal);
                }

                const session = userSessions.get(interaction.user.id) || {};
                session.guildId = serverId;
                userSessions.set(interaction.user.id, session);

                let channelOptions = [];
                const primaryViewer = session.selectedViewers[0];
                if (primaryViewer && primaryViewer.guilds && primaryViewer.guilds.has(serverId)) {
                    const guildData = primaryViewer.guilds.get(serverId);
                    if (guildData && guildData.channels) {
                        const voiceChannels = Array.from(guildData.channels.values()).filter(c => c.type === 2).slice(0, 24);
                        channelOptions = voiceChannels.map(vc => new StringSelectMenuOptionBuilder().setLabel(vc.name ? vc.name.slice(0, 100) : `Kênh ${vc.id}`).setDescription(`ID: ${vc.id}`).setValue(vc.id));
                    }
                }

                channelOptions.push(new StringSelectMenuOptionBuilder().setLabel('✏️ Nhập ID kênh thủ công').setValue('manual_channel_input'));

                const embedVoice = new EmbedBuilder().setTitle("CHỌN KÊNH VOICE").setColor(0x57F287);
                const selectChannel = new StringSelectMenuBuilder().setCustomId('select_channel_dropdown').setPlaceholder('Chọn kênh voice...').addOptions(channelOptions);
                const btnInputChannel = new ButtonBuilder().setCustomId('btn_input_channel').setLabel('Nhập ID kênh').setStyle(ButtonStyle.Secondary);

                return interaction.update({ embeds: [embedVoice], components: [new ActionRowBuilder().addComponents(selectChannel), new ActionRowBuilder().addComponents(btnInputChannel)] });
            }

            if (interaction.isStringSelectMenu() && interaction.customId === 'select_channel_dropdown') {
                const channelId = interaction.values[0];
                if (channelId === 'manual_channel_input') {
                    const modal = new ModalBuilder().setCustomId('modal_channel_id').setTitle('Nhập ID Kênh Voice & Streamer');
                    modal.addComponents(
                        new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('channel_id_input').setLabel('Voice Channel ID').setStyle(TextInputStyle.Short).setRequired(true)),
                        new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('streamer_id_input').setLabel('Streamer User ID').setStyle(TextInputStyle.Short).setRequired(true))
                    );
                    return await interaction.showModal(modal);
                }

                const session = userSessions.get(interaction.user.id);
                if (!session || !session.selectedViewers) return interaction.reply({ content: "❌ Hết hạn phiên!", flags: 64 });

                session.channelId = channelId;
                userSessions.set(interaction.user.id, session);

                let streamerOptions = [];
                const primaryViewer = session.selectedViewers[0];
                
                if (primaryViewer && primaryViewer.guilds && primaryViewer.guilds.has(session.guildId)) {
                    const guildData = primaryViewer.guilds.get(session.guildId);
                    
                    if (guildData && guildData.voiceStates) {
                        for (const [userId, vs] of guildData.voiceStates.entries()) {
                            if (vs.channelId === channelId) {
                                streamerOptions.push(
                                    new StringSelectMenuOptionBuilder()
                                        .setLabel(`Streamer ID: ${userId}`.slice(0, 100))
                                        .setDescription(`Đang trong kênh voice`)
                                        .setValue(userId)
                                );
                            }
                        }
                    }
                }

                if (streamerOptions.length === 0) {
                    streamerOptions.push(
                        new StringSelectMenuOptionBuilder()
                            .setLabel('✏️ Nhập Streamer ID thủ công (Click vào đây)')
                            .setDescription('Do cache chưa đồng bộ, hãy nhập ID người đang live')
                            .setValue('manual_streamer_input')
                    );
                } else if (streamerOptions.length < 25) {
                    streamerOptions.push(
                        new StringSelectMenuOptionBuilder()
                            .setLabel('✏️ Nhập Streamer ID thủ công khác')
                            .setValue('manual_streamer_input')
                    );
                }

                const realCount = streamerOptions.filter(o => o.data.value !== 'manual_streamer_input').length;
                const embedStreamer = new EmbedBuilder()
                    .setTitle("CHỌN STREAMER ĐỂ XEM LIVE")
                    .setDescription(`💡 Đã tìm thấy **${realCount}** streamer trong kênh. Hãy chọn bên dưới:`)
                    .setColor(0xFEE75C);

                const selectStreamer = new StringSelectMenuBuilder()
                    .setCustomId('select_streamer_dropdown')
                    .setPlaceholder('Chọn streamer hoặc nhập ID...')
                    .addOptions(streamerOptions);

                return interaction.update({ embeds: [embedStreamer], components: [new ActionRowBuilder().addComponents(selectStreamer)] });
            }

            if (interaction.isStringSelectMenu() && interaction.customId === 'select_streamer_dropdown') {
                const streamerId = interaction.values[0];
                if (streamerId === 'manual_streamer_input') {
                    const modal = new ModalBuilder().setCustomId('modal_streamer_id_only').setTitle('Nhập Streamer ID');
                    modal.addComponents(new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('streamer_id_input').setLabel('Streamer User ID').setStyle(TextInputStyle.Short).setRequired(true)));
                    return await interaction.showModal(modal);
                }

                const session = userSessions.get(interaction.user.id);
                if (!session || !session.selectedViewers || !session.channelId) return interaction.reply({ content: "❌ Hết hạn phiên!", flags: 64 });

                const targets = session.selectedViewers;
                const { guildId, channelId } = session;

                await interaction.update({
                    content: `🚀 **Đã kích hoạt xem live cho ${targets.length} viewer!**`,
                    components: []
                });

                targets.forEach((viewer, index) => {
                    setTimeout(() => { viewer.triggerView(guildId, channelId, streamerId); }, index * 150);
                });
                userSessions.delete(interaction.user.id);
            }

            if (interaction.isModalSubmit() && interaction.customId === 'modal_streamer_id_only') {
                const streamerId = interaction.fields.getTextInputValue('streamer_id_input').trim();
                const session = userSessions.get(interaction.user.id);

                if (!session || !session.selectedViewers || !session.channelId) {
                    return await interaction.reply({ content: "❌ Phiên làm việc đã hết hạn hoặc không tìm thấy thông tin kênh!", flags: 64 });
                }

                const targets = session.selectedViewers;
                const { guildId, channelId } = session;

                await interaction.reply({
                    content: `🚀 **Đã kích hoạt xem live cho ${targets.length} viewer!**\n` +
                             `📌 **Server ID:** \`${guildId}\`\n` +
                             `🔊 **Voice Channel ID:** \`${channelId}\`\n` +
                             `🎥 **Streamer ID:** \`${streamerId}\``,
                    flags: 64
                });

                targets.forEach((viewer, index) => {
                    setTimeout(() => {
                        viewer.triggerView(guildId, channelId, streamerId);
                    }, index * 150);
                });

                userSessions.delete(interaction.user.id);
            }

            if (interaction.isChatInputCommand() && interaction.commandName === 'add') {
                const rawToken = interaction.options.getString('token').trim();
                const result = await processAndSaveTokens(interaction.user.id, [rawToken]);
                return interaction.reply({ content: result.message, flags: 64 });
            }
        });

        controllerBot.login(MAIN_BOT_TOKEN);
    } catch (err) {}
})();
