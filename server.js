import express from 'express';
import http from 'http';
import { Server } from 'socket.io';
import webpush from 'web-push';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 1e8 });

app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));
app.use(express.static(path.join(__dirname)));

const PUSH_STATE_FILE = path.join(__dirname, 'push-state.json');
const OFFLINE_MSGS_FILE = path.join(__dirname, 'offline-messages.json');
const GROUPS_FILE = path.join(__dirname, 'groups-state.json');
const USER_LANGS_FILE = path.join(__dirname, 'user-languages.json');

let pushState = {
  vapidKeys: null,
  subscriptions: {}
};

if (fs.existsSync(PUSH_STATE_FILE)) {
  try {
    pushState = JSON.parse(fs.readFileSync(PUSH_STATE_FILE, 'utf8'));
  } catch (e) {}
}

if (!pushState.vapidKeys) {
  if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
    pushState.vapidKeys = {
      publicKey: process.env.VAPID_PUBLIC_KEY,
      privateKey: process.env.VAPID_PRIVATE_KEY
    };
  } else {
    pushState.vapidKeys = webpush.generateVAPIDKeys();
  }
  fs.writeFileSync(PUSH_STATE_FILE, JSON.stringify(pushState, null, 2));
}

webpush.setVapidDetails(
  'mailto:admin@habla.com',
  pushState.vapidKeys.publicKey,
  pushState.vapidKeys.privateKey
);

let offlineMessages = {};
if (fs.existsSync(OFFLINE_MSGS_FILE)) {
  try {
    offlineMessages = JSON.parse(fs.readFileSync(OFFLINE_MSGS_FILE, 'utf8'));
  } catch (e) {}
}

let groupsState = {};
if (fs.existsSync(GROUPS_FILE)) {
  try {
    groupsState = JSON.parse(fs.readFileSync(GROUPS_FILE, 'utf8'));
  } catch (e) {}
}

let userLanguages = {};
if (fs.existsSync(USER_LANGS_FILE)) {
  try {
    userLanguages = JSON.parse(fs.readFileSync(USER_LANGS_FILE, 'utf8'));
  } catch (e) {}
}

function saveOfflineMessages() {
  try {
    fs.writeFileSync(OFFLINE_MSGS_FILE, JSON.stringify(offlineMessages, null, 2));
  } catch (e) {}
}

function savePushState() {
  try {
    fs.writeFileSync(PUSH_STATE_FILE, JSON.stringify(pushState, null, 2));
  } catch (e) {}
}

function saveGroupsState() {
  try {
    fs.writeFileSync(GROUPS_FILE, JSON.stringify(groupsState, null, 2));
  } catch (e) {}
}

function saveUserLanguages() {
  try {
    fs.writeFileSync(USER_LANGS_FILE, JSON.stringify(userLanguages, null, 2));
  } catch (e) {}
}

function setLangSafe(uname, lang) {
  if (!uname || !lang || lang === 'Russian') return;
  const key = uname.toLowerCase().trim();
  if (!key) return;
  if (userLanguages[key] !== lang) {
    userLanguages[key] = lang;
    saveUserLanguages();
  }
}

app.get('/api/vapid-public-key', (req, res) => {
  res.json({ publicKey: pushState.vapidKeys.publicKey });
});

const GROQ_API_KEY = process.env.GROQ_API_KEY || '';

const FALLBACK_MODELS = [
  'llama-3.3-70b-versatile',
  'llama-3.1-70b-versatile',
  'llama-3.1-8b-instant',
  'gemma2-9b-it'
];

async function polishAndTranslate(rawText, targetLang, nativeLang = 'Ukrainian') {
  if (!GROQ_API_KEY || !rawText) {
    return { polishedOriginal: rawText, translatedText: rawText };
  }

  const safeNativeLang = (nativeLang === 'Russian') ? 'Ukrainian' : (nativeLang || 'Ukrainian');
  const safeTargetLang = (targetLang === 'Russian') ? 'Ukrainian' : (targetLang || 'Ukrainian');

  let modelsToTry = [...FALLBACK_MODELS];

  try {
    const modelsRes = await fetch('https://api.groq.com/openai/v1/models', {
      headers: { 'Authorization': `Bearer ${GROQ_API_KEY}` }
    });
    const modelsData = await modelsRes.json();
    if (modelsData && modelsData.data) {
      const activeGroqModels = modelsData.data
        .map(m => m.id)
        .filter(id => !id.includes('whisper') && !id.includes('embed') && !id.includes('guard'));
      if (activeGroqModels.length > 0) {
        modelsToTry = [...new Set([...FALLBACK_MODELS.filter(m => activeGroqModels.includes(m)), ...activeGroqModels])];
      }
    }
  } catch (e) {}

  for (const model of modelsToTry) {
    try {
      const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${GROQ_API_KEY}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          model: model,
          response_format: { type: 'json_object' },
          messages: [
            {
              role: 'system',
              content: `You are an expert bilingual interpreter and native-speaker editor.
The speaker's interface/native language is ${safeNativeLang}, and the listener's target language is ${safeTargetLang}.
The input comes from voice-to-text transcription and may contain speech recognition errors, phonetic distortions, mixed words, or a heavy foreign accent.

CRITICAL STRICT RULES:
1. RUSSIAN IS STRICTLY BANNED: Never output a single Russian word, Russian spelling, or Russian letter (like ы, э, ъ, ё) in either "polishedOriginal" or "translatedText".
2. RESPECT SPEAKER'S NATIVE LANGUAGE (${safeNativeLang}):
   - Restore speaker's true intended meaning into pure, fluent ${safeNativeLang}.
3. TRANSLATION ("translatedText"):
   - Translate cleanly and naturally into ${safeTargetLang}.

Return ONLY valid JSON with exact keys:
{"polishedOriginal": "...", "translatedText": "..."}`
            },
            { role: 'user', content: rawText }
          ],
          temperature: 0.1
        })
      });

      const data = await response.json();
      if (data.error) continue;

      const content = data.choices?.[0]?.message?.content?.trim();
      if (content) {
        const parsed = JSON.parse(content);
        if (parsed.translatedText) {
          return {
            polishedOriginal: (parsed.polishedOriginal || rawText).trim(),
            translatedText: parsed.translatedText.trim()
          };
        }
      }
    } catch (e) {}
  }

  return { polishedOriginal: rawText, translatedText: rawText };
}

async function transcribeAudio(base64Audio) {
  if (!GROQ_API_KEY || !base64Audio) return 'Voice message';
  try {
    const base64Data = base64Audio.split(';base64,').pop();
    const buffer = Buffer.from(base64Data, 'base64');
    const blob = new Blob([buffer], { type: 'audio/webm' });

    const formData = new FormData();
    formData.append('file', blob, 'audio.webm');
    formData.append('model', 'whisper-large-v3');
    formData.append('temperature', '0');
    formData.append(
      'prompt',
      'Привіт, що ти сьогодні робиш? Як справи? Дякую! Hola, ¿cómo estás? Hallo, wie geht es dir? Hello, how are you? Bonjour, comment ça va?'
    );

    const response = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${GROQ_API_KEY}` },
      body: formData
    });
    const data = await response.json();
    return data.text?.trim() || 'Voice message';
  } catch (e) {
    return 'Voice message';
  }
}

let activeSockets = {};
let userCustomizations = {};
const deliveryQueues = new Map();

function enqueueTask(queueKey, fn) {
  const prev = deliveryQueues.get(queueKey) || Promise.resolve();
  const next = prev.then(fn).catch(() => {});
  deliveryQueues.set(queueKey, next);
  return next;
}

function deliverPendingMessages(socket, username) {
  const cleanUser = username.toLowerCase().trim();
  if (offlineMessages[cleanUser] && offlineMessages[cleanUser].length > 0) {
    socket.emit('sync-offline-messages', offlineMessages[cleanUser]);
    delete offlineMessages[cleanUser];
    saveOfflineMessages();
  }
}

function getGroupsForUser(uname) {
  const clean = (uname || '').toLowerCase().trim();
  if (!clean) return [];
  return Object.values(groupsState).filter(
    (g) => Array.isArray(g.members) && g.members.some((m) => m.toLowerCase() === clean)
  );
}

function sendGroupsUpdate(uname) {
  const clean = (uname || '').toLowerCase().trim();
  if (!clean) return;
  const userGroups = getGroupsForUser(clean);
  Object.entries(activeSockets).forEach(([sid, sockUser]) => {
    if (sockUser && sockUser.toLowerCase().trim() === clean) {
      io.to(sid).emit('groups-updated', userGroups);
    }
  });
}

io.on('connection', (socket) => {
  let currentUsername = null;

  socket.on('join', ({ username, lang }) => {
    if (!username) return;
    currentUsername = username.trim();
    activeSockets[socket.id] = currentUsername;
    const cleanKey = currentUsername.toLowerCase();

    if (lang && lang !== 'Russian') {
      setLangSafe(currentUsername, lang);
    } else if (!userLanguages[cleanKey]) {
      setLangSafe(currentUsername, 'Ukrainian');
    }

    socket.emit('sync-customizations', userCustomizations);
    socket.emit('groups-updated', getGroupsForUser(currentUsername));
    deliverPendingMessages(socket, currentUsername);
    broadcastUsers();
  });

  socket.on('request-offline-messages', (username) => {
    if (username) deliverPendingMessages(socket, username);
  });

  socket.on('update-language', (lang) => {
    if (currentUsername && lang && lang !== 'Russian') {
      setLangSafe(currentUsername, lang);
    }
  });

  socket.on('subscribe-push', ({ username, subscription }) => {
    if (username && subscription) {
      pushState.subscriptions[username.toLowerCase().trim()] = subscription;
      savePushState();
    }
  });

  socket.on('update-customization', ({ targetName, color, avatar }) => {
    if (!targetName) return;
    userCustomizations[targetName] = { color, avatar };
    io.emit('sync-customizations', userCustomizations);
  });

  socket.on('add-contact', () => {
    socket.emit('sync-customizations', userCustomizations);
  });

  socket.on('create-group', ({ groupName, creator }) => {
    const cleanGroupName = (groupName || '').trim();
    const cleanCreator = (creator || currentUsername || '').trim();
    if (!cleanGroupName || !cleanCreator) return;

    const groupId = 'grp_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 5);
    groupsState[groupId] = {
      id: groupId,
      name: cleanGroupName,
      creator: cleanCreator,
      members: [cleanCreator],
      langs: [userLanguages[cleanCreator.toLowerCase()] || 'Ukrainian']
    };
    saveGroupsState();
    sendGroupsUpdate(cleanCreator);
  });

  socket.on('join-group', ({ groupId, username: memberName, lang }) => {
    const cleanMember = (memberName || currentUsername || '').trim();
    const grp = groupsState[groupId];
    if (!grp || !cleanMember) return;
    if (lang && lang !== 'Russian') {
      setLangSafe(cleanMember, lang);
    }
    if (!grp.members.some((m) => m.toLowerCase() === cleanMember.toLowerCase())) {
      grp.members.push(cleanMember);
    }
    const memberLang = userLanguages[cleanMember.toLowerCase()] || 'Ukrainian';
    if (!Array.isArray(grp.langs)) grp.langs = [];
    if (!grp.langs.includes(memberLang)) grp.langs.push(memberLang);
    saveGroupsState();
    grp.members.forEach((m) => sendGroupsUpdate(m));
  });

  async function deliverDirect(recipientName, senderName, senderLang, rawInputText, groupMeta = null) {
    const cleanRecipient = (recipientName || '').toLowerCase().trim();
    if (!cleanRecipient) return null;

    const recipientSocketIds = Object.keys(activeSockets).filter(
      id => activeSockets[id] && activeSockets[id].toLowerCase().trim() === cleanRecipient
    );

    const foundKey = Object.keys(userLanguages).find(k => k.toLowerCase() === cleanRecipient);
    const recipientLang = foundKey ? userLanguages[foundKey] : ((senderLang === 'Ukrainian') ? 'English' : 'Ukrainian');

    const { polishedOriginal, translatedText } = await polishAndTranslate(rawInputText, recipientLang, senderLang);

    const messagePayload = {
      id: Date.now() + '_' + Math.random().toString(36).slice(2, 7),
      sender: senderName,
      senderLang: senderLang,
      recipient: recipientName,
      groupId: groupMeta ? groupMeta.id : null,
      groupName: groupMeta ? groupMeta.name : null,
      text: translatedText,
      originalText: polishedOriginal,
      timestamp: Date.now()
    };

    if (recipientSocketIds.length > 0) {
      recipientSocketIds.forEach((sid) => io.to(sid).emit('incoming-message', messagePayload));
    } else {
      if (!offlineMessages[cleanRecipient]) {
        offlineMessages[cleanRecipient] = [];
      }
      offlineMessages[cleanRecipient].push(messagePayload);
      saveOfflineMessages();
    }

    if (pushState.subscriptions[cleanRecipient]) {
      const unreadTotal = (offlineMessages[cleanRecipient]?.length) || 1;
      const pushTitle = groupMeta ? `${groupMeta.name} (${senderName})` : senderName;
      const pushPayload = JSON.stringify({
        title: pushTitle,
        body: translatedText,
        tag: groupMeta ? `habla-grp-${groupMeta.id}` : `habla-${senderName.toLowerCase()}`,
        unreadCount: unreadTotal,
        sound: '/mixkit-retro-game-notification-212.wav',
        url: '/'
      });
      webpush.sendNotification(pushState.subscriptions[cleanRecipient], pushPayload).catch(() => {});
    }

    return messagePayload;
  }

  async function handleOutgoingMessage(data, rawInputText, socketEmitter) {
    const senderName = (data.sender || currentUsername || 'Habla').trim();
    const cleanSenderKey = senderName.toLowerCase();

    if (data.senderLang && data.senderLang !== 'Russian') {
      setLangSafe(senderName, data.senderLang);
    }

    const senderLang = userLanguages[cleanSenderKey] ||
      ((data.senderLang && data.senderLang !== 'Russian') ? data.senderLang : 'Ukrainian');

    if (data.isGroup && data.recipient && groupsState[data.recipient]) {
      const grp = groupsState[data.recipient];
      await enqueueTask(`grp_${grp.id}`, async () => {
        const recipients = grp.members.filter((m) => m.toLowerCase() !== cleanSenderKey);
        let firstSent = null;
        for (const member of recipients) {
          const delivered = await deliverDirect(member, senderName, senderLang, rawInputText, { id: grp.id, name: grp.name });
          if (!firstSent && delivered) firstSent = delivered;
        }
        const echoPayload = firstSent || {
          id: Date.now() + '_' + Math.random().toString(36).slice(2, 7),
          sender: senderName,
          senderLang,
          recipient: grp.id,
          groupId: grp.id,
          groupName: grp.name,
          text: rawInputText,
          originalText: rawInputText,
          timestamp: Date.now()
        };
        socketEmitter.emit('incoming-message', {
          ...echoPayload,
          isSent: true
        });
      });
      return;
    }

    const cleanRecipient = (data.recipient || '').toLowerCase().trim();
    await enqueueTask(`dm_${cleanRecipient}`, async () => {
      const delivered = await deliverDirect(data.recipient, senderName, senderLang, rawInputText, null);
      if (delivered) {
        socketEmitter.emit('incoming-message', {
          ...delivered,
          isSent: true
        });
      }
    });
  }

  socket.on('text-message', async (data) => {
    await handleOutgoingMessage(data, data.text, socket);
  });

  socket.on('voice-message', async (data) => {
    const transcribedText = await transcribeAudio(data.audio);
    await handleOutgoingMessage(data, transcribedText, socket);
  });

  socket.on('disconnect', () => {
    delete activeSockets[socket.id];
    broadcastUsers();
  });
});

function broadcastUsers() {
  const usersList = Object.values(activeSockets).map(name => ({ name, isOnline: true }));
  io.emit('update-users', usersList);
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
});
