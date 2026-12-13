require('dotenv').config(); // 載入環境變數
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const fs = require('fs');//引入檔案讀寫模組
// 引入 Discord 機器人套件
const { Client, GatewayIntentBits, ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } = require('discord.js');

// 1. 引入 Firebase Admin SDK
const { initializeApp, cert } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

const backupDir = path.join(__dirname, 'backups');
if (!fs.existsSync(backupDir)) {
    fs.mkdirSync(backupDir);
}

// --- Firebase 初始化 ---
let serviceAccount;
if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
} else {
    serviceAccount = require('./serviceAccountKey.json');
}

initializeApp({
    credential: cert(serviceAccount)
});

const db = getFirestore(undefined, 'default');
const dictDocRef = db.collection('dictionary').doc('main');
// ------------------------

// 啟動 Discord 機器人
const discordClient = new Client({ intents: [GatewayIntentBits.Guilds] });
if (process.env.DISCORD_TOKEN) {
    discordClient.login(process.env.DISCORD_TOKEN).catch((err) => {
        console.error('❌ Discord 機器人登入失敗:', err);
    });
} else {
    console.warn('⚠️ 未設定 DISCORD_TOKEN，Discord 審核與回饋通知功能將停用。');
}

discordClient.once('ready', () => {
    console.log(`🤖 Discord 機器人已上線: ${discordClient.user.tag}`);
});

// 簡易 IP 速率限制，防止 /api/report 與 /api/feedback 遭惡意洗版
const rateLimitMap = new Map();
function checkRateLimit(req, res, maxRequests = 30, windowMs = 60 * 1000) {
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    const now = Date.now();
    const record = rateLimitMap.get(ip);
    if (!record || now - record.start > windowMs) {
        rateLimitMap.set(ip, { start: now, count: 1 });
        return true;
    }
    if (record.count >= maxRequests) {
        res.status(429).json({ success: false, error: '操作過於頻繁，請稍後再試' });
        return false;
    }
    record.count += 1;
    return true;
}

app.use(express.json());

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

// --- 修改：直接從 Firebase 讀取字典檔傳給前端 ---
app.get('/dict.json', async (req, res) => {
    try {
        const doc = await dictDocRef.get();
        if (doc.exists) {
            console.log("資料庫讀取結果:", doc.data());
            res.json(doc.data());
        } else {
            res.json({}); // 若資料庫內無資料則回傳空物件
        }
    } catch (err) {
        console.error('從 Firebase 讀取字典失敗:', err);
        res.status(500).json({ error: '無法取得字典檔' });
    }
});

// --- 修改：寫入新用語到 Firebase ---
async function updateFirebaseDict(cnTerm, twTerm) {
    // 使用 { merge: true }，只會新增/更新該欄位，不會覆蓋整份資料
    await dictDocRef.set({
        [cnTerm]: twTerm
    }, { merge: true });
}

async function backupDictionary() {
    try {
        const doc = await dictDocRef.get();
        if (doc.exists) {
            const data = doc.data();
            // 產生如 2026-09-21T18-30-00 格式的時間戳記
            const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
            const filePath = path.join(backupDir, `dict_backup_${timestamp}.json`);
            
            // 將整份 Firebase 字典寫入本地端檔案
            fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
            console.log(`✅ 字典已成功本地備份至: ${filePath}`);
        }
    } catch (err) {
        console.error('❌ 備份字典失敗:', err);
    }
}

// --- 接收前端回報，並發送附帶按鈕的 Discord 訊息 ---
app.post('/api/report', async (req, res) => {
    if (!checkRateLimit(req, res, 30, 60 * 1000)) return;

    const { type } = req.body || {};
    let { cnTerm, twTerm } = req.body || {};

    const allowedTypes = new Set(['missing', 'wrong', 'protect']);
    if (!allowedTypes.has(type)) {
        return res.status(400).json({ success: false, error: '無效的回報類型' });
    }
    if (typeof cnTerm !== 'string' || typeof twTerm !== 'string') {
        return res.status(400).json({ success: false, error: '詞彙格式錯誤' });
    }

    cnTerm = cnTerm.replace(/[\r\n]/g, '').trim();
    twTerm = twTerm.replace(/[\r\n]/g, '').trim();
    if (type === 'protect' && cnTerm && !twTerm) {
        twTerm = cnTerm;
    }

    if (!cnTerm || !twTerm) {
        return res.status(400).json({ success: false, error: '詞彙不可為空' });
    }
    if (cnTerm.length > 45 || twTerm.length > 45) {
        return res.status(400).json({ success: false, error: '單筆詞彙長度不可超過 45 字元' });
    }

    try {
        if (!process.env.DISCORD_TOKEN || !process.env.DISCORD_CHANNEL_ID || !discordClient.isReady()) {
            return res.status(503).json({ success: false, error: 'Discord 服務尚未就緒' });
        }

        const channel = await discordClient.channels.fetch(process.env.DISCORD_CHANNEL_ID);

        // 修正：根據回報類型正確顯示名稱
        let typeText = '錯誤用語';
        if (type === 'missing') typeText = '缺少用語';
        else if (type === 'protect') typeText = '保護/例外用語';

        // 建立訊息卡片
        const embed = new EmbedBuilder()
            .setTitle("🚨 收到新的用語回報")
            .setColor(0x3498db)
            .addFields(
                { name: "回報類型", value: typeText, inline: true },
                { name: "中國用語", value: cnTerm, inline: true },
                { name: "台灣用語", value: twTerm, inline: true }
            );

        // 使用換行符分隔避免詞彙中的底線「_」截斷資料，且長度受限於 45+45+9 <= 99 字元（符合 Discord 100 字元上限）
        const row = new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId(`approve\n${cnTerm}\n${twTerm}`)
                .setLabel('✅ 同意並自動加入字典')
                .setStyle(ButtonStyle.Success),
            new ButtonBuilder()
                .setCustomId(`reject\n${cnTerm}\n${twTerm}`)
                .setLabel('❌ 拒絕')
                .setStyle(ButtonStyle.Danger)
        );

        await channel.send({ embeds: [embed], components: [row] });
        res.json({ success: true, message: '回報成功' });
    } catch (err) {
        console.error('發送 Discord 失敗:', err);
        res.status(500).json({ success: false, error: '回報發送失敗' });
    }
});

// ==========================================
// 新增：處理前端的意見回饋
// ==========================================
app.post('/api/feedback', async (req, res) => {
    if (!checkRateLimit(req, res, 15, 60 * 1000)) return;

    const rawContent = req.body?.content;
    if (typeof rawContent !== 'string' || !rawContent.trim()) {
        return res.status(400).json({ success: false, error: '內容不可為空' });
    }

    const content = rawContent.trim().slice(0, 1800).replace(/```/g, '`\u200b``');

    try {
        if (!process.env.DISCORD_TOKEN || !process.env.DISCORD_CHANNEL_ID || !discordClient.isReady()) {
            return res.status(503).json({ success: false, error: 'Discord 服務尚未就緒' });
        }

        const channel = await discordClient.channels.fetch(process.env.DISCORD_CHANNEL_ID);
        
        // 建立意見回饋專用的訊息卡片
        const embed = new EmbedBuilder()
            .setTitle("💡 收到新的意見回饋")
            .setColor(0xf1c40f) // 黃色以利區分
            .setDescription(`\`\`\`text\n${content}\n\`\`\``)
            .setTimestamp();

        // 意見回饋不需要按鈕，直接送出即可
        await channel.send({ embeds: [embed] });
        res.json({ success: true, message: '回饋發送成功' });
    } catch (err) {
        console.error('發送意見回饋至 Discord 失敗:', err);
        res.status(500).json({ success: false, error: '回饋發送失敗' });
    }
});

// --- 監聽 Discord 按紐動作 ---
discordClient.on('interactionCreate', async interaction => {
    if (!interaction.isButton()) return;

    const customId = interaction.customId;
    let action, cnTerm, twTerm;
    if (customId.includes('\n')) {
        [action, cnTerm, twTerm] = customId.split('\n');
    } else {
        // 相容舊版以底線分隔的按鈕訊息
        const parts = customId.split('_');
        action = parts[0];
        cnTerm = parts[1];
        twTerm = parts.slice(2).join('_');
    }

    if (!cnTerm || !twTerm) return;

    if (action === 'approve') {
        await interaction.deferUpdate(); 
        
        try {
            // 呼叫寫入 Firebase 函式
            await updateFirebaseDict(cnTerm, twTerm);

            // 👇 新增這行：觸發本地自動備份
            await backupDictionary();
            
            // 修改原始訊息（注意：換成 Firebase 後是「即時生效」！）
            await interaction.editReply({ 
                content: `🎉 **已自動將 \`${cnTerm} ->${twTerm}\` 加入 Firebase 字典！**\n(前端網頁重新整理即可立刻看到效果)`, 
                embeds: [], components: [] 
            });
        } catch (error) {
            console.error("更新 Firebase 失敗:", error);
            await interaction.editReply({ content: "⚠️ 更新 Firebase 失敗，請檢查權限設定！", components: [] });
        }
    } else if (action === 'reject') {
        await interaction.update({ 
            content: `🚫 **已拒絕** \`${cnTerm} ->${twTerm}\` 的回報。`, 
            embeds: [], components: [] 
        });
    }
});

// --- Socket.io 邏輯 (完全維持原樣) ---
const activeRooms = new Map();
const socketInfo = new Map();

io.on('connection', (socket) => {
    socket.on('createRoom', (data) => {
        const userId = typeof data?.id === 'string' && data.id.trim() ? data.id.trim().slice(0, 30) : 'Anonymous';
        const room = Math.random().toString(36).substring(2, 10);
        activeRooms.set(room, new Set([socket.id]));
        socketInfo.set(socket.id, { room, id: userId });
        socket.join(room);
        socket.emit('roomCreated', { room });
        socket.emit('sysMessage', `您已成功建立並加入聊天室。`);
    });

    socket.on('joinRoom', (data) => {
        const room = typeof data?.room === 'string' ? data.room.trim() : '';
        const userId = typeof data?.id === 'string' && data.id.trim() ? data.id.trim().slice(0, 30) : 'Anonymous';
        if (!room || !activeRooms.has(room)) {
            socket.emit('roomError', '此聊天室已經失效或不存在！');
            return;
        }
        const prev = socketInfo.get(socket.id);
        if (prev && prev.room === room) return;
        activeRooms.get(room).add(socket.id);
        socketInfo.set(socket.id, { room, id: userId });
        socket.join(room);
        socket.to(room).emit('sysMessage', `${userId} 已匿名加入聊天室`);
        socket.emit('roomJoined', { room });
        socket.emit('sysMessage', `您已成功加入聊天室。`);
    });

    socket.on('sendMessage', (data) => {
        const room = typeof data?.room === 'string' ? data.room.trim() : '';
        const text = typeof data?.text === 'string' ? data.text.trim() : '';
        const info = socketInfo.get(socket.id);
        if (!room || !text || !info || info.room !== room || !activeRooms.has(room)) {
            return;
        }
        io.to(room).emit('receiveMessage', { id: info.id, text });
    });

    socket.on('disconnect', () => {
        const info = socketInfo.get(socket.id);
        if (info) {
            const { room, id } = info;
            socket.to(room).emit('sysMessage', `${id} 已離開聊天室`);
            const roomUsers = activeRooms.get(room);
            if (roomUsers) {
                roomUsers.delete(socket.id);
                if (roomUsers.size === 0) activeRooms.delete(room);
            }
            socketInfo.delete(socket.id);
        }
    });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
    console.log(`伺服器已啟動: http://localhost:${PORT}`);
});