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

const APP_VERSION = '3.6.0';

app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));
app.use(express.static(path.join(__dirname)));

const PUSH_STATE_FILE = path.join(__dirname, 'push-state.json');
const OFFLINE_MSGS_FILE = path.join(__dirname, 'offline-messages.json');
const USER_LANGS_FILE = path.join(__dirname, 'user-languages.json');
const GROUPS_FILE = path.join(__dirname, 'groups-state.json');
const USERS_REGISTRY_FILE = path.join(__dirname, 'users-registry.json');

let pushState = { vapidKeys: null, subscriptions: {} };
if (fs.existsSync(PUSH_STATE_FILE)) {
  try { pushState = JSON.parse(fs.readFileSync(PUSH_STATE_FILE, 'utf8')); } catch (e) {}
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
  try { offlineMessages = JSON.parse(fs.readFileSync(OFFLINE_MSGS_FILE, 'utf8')); } catch (e) {}
}

let userLanguages = {};
if (fs.existsSync(USER_LANGS_FILE)) {
  try { userLanguages = JSON.parse(fs.readFileSync(USER_LANGS_FILE, 'utf8')); } catch (e) {}
}

let groupsState = {};
if (fs.existsSync(GROUPS_FILE)) {
  try { groupsState = JSON.parse(fs.readFileSync(GROUPS_FILE, 'utf8')); } catch (e) {}
}

let usersRegistry = {};
if (fs.existsSync(USERS_REGISTRY_FILE)) {
  try { usersRegistry = JSON.parse(fs.readFileSync(USERS_REGISTRY_FILE, 'utf8')); } catch (e) {}
}

function saveOfflineMessages() {
  try { fs.writeFileSync(OFFLINE_MSGS_FILE, JSON.stringify(offlineMessages, null, 2)); } catch (e) {}
}
function savePushState() {
  try { fs.writeFileSync(PUSH_STATE_FILE, JSON.stringify(pushState, null, 2)); } catch (e) {}
}
function saveUserLanguages() {
  try { fs.writeFileSync(USER_LANGS_FILE, JSON.stringify(userLanguages, null, 2)); } catch (e) {}
}
function saveGroupsState() {
  try { fs.writeFileSync(GROUPS_FILE, JSON.stringify(groupsState, null, 2)); } catch (e) {}
}
function saveUsersRegistry() {
  try { fs.writeFileSync(USERS_REGISTRY_FILE, JSON.stringify(usersRegistry, null, 2)); } catch (e) {}
}

const HOMOGLYPH_MAP = {
  'а': 'a', 'е': 'e', 'і': 'i', 'о': 'o', 'р': 'p', 'с': 'c', 'у': 'y', 'х': 'x',
  'к': 'k', 'м': 'm', 'н': 'h', 'т': 't', 'в': 'b', 'ѕ': 's', 'ј': 'j', 'ԁ': 'd',
  '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't'
};

function normalizeCanonicalNick(rawName) {
  const lower = String(rawName || '').toLowerCase().trim().replace(/\s+/g, '');
  let out = '';
  for (const ch of lower) {
    out += HOMOGLYPH_MAP[ch] || ch;
  }
  return out;
}

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
function pruneInactiveProfiles() {
  const now = Date.now();
  let changed = false;
  for (const [key, rec] of Object.entries(usersRegistry)) {
    if (rec && rec.lastActive && (now - rec.lastActive > THIRTY_DAYS_MS)) {
      delete usersRegistry[key];
      changed = true;
    }
  }
  if (changed) saveUsersRegistry();
}
setInterval(pruneInactiveProfiles, 6 * 60 * 60 * 1000);

function setUserLanguageSafe(username, lang) {
  if (!username || !lang || lang === 'Russian') return;
  const cleanKey = username.toLowerCase().trim();
  const canonKey = normalizeCanonicalNick(username);
  if (cleanKey) userLanguages[cleanKey] = lang;
  if (canonKey) userLanguages[canonKey] = lang;
  if (usersRegistry[canonKey]) {
    usersRegistry[canonKey].lang = lang;
    usersRegistry[canonKey].lastActive = Date.now();
    saveUsersRegistry();
  }
  saveUserLanguages();
}

app.get('/api/vapid-public-key', (req, res) => {
  res.json({ publicKey: pushState.vapidKeys.publicKey, version: APP_VERSION });
});

app.get('/api/version', (req, res) => {
  res.json({ version: APP_VERSION });
});

const GROQ_API_KEY = process.env.GROQ_API_KEY || '';
const FALLBACK_MODELS = [
  'llama-3.3-70b-versatile',
  'llama-3.1-70b-versatile',
  'llama-3.1-8b-instant'
];

async function polishAndTranslate(rawText, targetLang, nativeLang = 'Ukrainian') {
  if (!rawText) return { polishedOriginal: '', translatedText: '' };
  if (!GROQ_API_KEY) return { polishedOriginal: rawText, translatedText: rawText };

  const safeNativeLang = (nativeLang === 'Russian') ? 'Ukrainian' : (nativeLang || 'Ukrainian');
  const safeTargetLang = (targetLang === 'Russian') ? 'Ukrainian' : (targetLang || 'English');

  for (const model of FALLBACK_MODELS) {
    try {
      const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${GROQ_API_KEY}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          model,
          response_format: { type: 'json_object' },
          messages: [
            {
              role: 'system',
              content: `You are an expert bilingual interpreter, native-speaker editor, and context-aware linguist.
The speaker's native/interface language is ${safeNativeLang}, and the listener's target language is ${safeTargetLang}.
Input comes from speech-to-text or text chat and may include slang, idioms, colloquialisms, voice recognition typos, or foreign accents.

STRICT RULES:
1. RUSSIAN IS STRICTLY FORBIDDEN: Never output a single Russian word, Russian spelling, or Russian characters (ы, э, ъ, ё) in either "polishedOriginal" or "translatedText".
2. CONTEXT, SLANG & CLARITY:
   - Understand conversational slang, regional expressions, and context accurately.
   - Repair phonetic speech-to-text glitches and surzhyk into clear, natural, native ${safeNativeLang} in "polishedOriginal" without losing the speaker's tone or meaning.
   - Never produce gibberish, machine artifacts, or untranslated foreign fragments.
3. TARGET TRANSLATION ("translatedText"):
   - If ${safeNativeLang} === ${safeTargetLang}, set "translatedText" identical to "polishedOriginal".
   - Otherwise, translate the exact contextual meaning into natural, idiomatic, crystal-clear ${safeTargetLang} that any native listener understands effortlessly.

Return ONLY valid JSON:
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
  if (!GROQ_API_KEY || !base64Audio) return '';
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
      'Привіт, як справи? Що нового? Дякую! Hola, ¿cómo estás? Hallo, wie geht es dir? Hello, how are you? Bonjour, comment ça va?'
    );

    const response = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${GROQ_API_KEY}` },
      body: formData
    });
    const data = await response.json();
    return (data.text || '').trim();
  } catch (e) {
    return '';
  }
}

let activeSockets = {};
let userCustomizations = {};

function findSocketIdsByUser(targetName) {
  const canonTarget = normalizeCanonicalNick(targetName);
  const lowerTarget = String(targetName || '').toLowerCase().trim();
  return Object.entries(activeSockets)
    .filter(([, info]) => info && (info.canonKey === canonTarget || info.username.toLowerCase() === lowerTarget))
    .map(([id]) => id);
}

function deliverPendingMessages(socket, username) {
  const cleanUser = username.toLowerCase().trim();
  const canonUser = normalizeCanonicalNick(username);
  const list = [
    ...(offlineMessages[cleanUser] || []),
    ...(canonUser !== cleanUser ? (offlineMessages[canonUser] || []) : [])
  ];
  if (list.length > 0) {
    socket.emit('sync-offline-messages', list);
    delete offlineMessages[cleanUser];
    delete offlineMessages[canonUser];
    saveOfflineMessages();
  }
}

function getUserGroups(username) {
  const canonUser = normalizeCanonicalNick(username);
  if (!canonUser) return [];
  return Object.values(groupsState).filter(
    (g) => Array.isArray(g.members) && g.members.some((m) => normalizeCanonicalNick(m) === canonUser)
  );
}

function enrichGroupMembers(grp) {
  return (grp.members || []).map((m) => {
    const canon = normalizeCanonicalNick(m);
    const lower = m.toLowerCase().trim();
    const isOnline = findSocketIdsByUser(m).length > 0;
    const lang = userLanguages[canon] || userLanguages[lower] || (usersRegistry[canon]?.lang) || 'Ukrainian';
    return {
      name: m,
      isOnline,
      lang,
      color: userCustomizations[m]?.color || null,
      avatar: userCustomizations[m]?.avatar || null
    };
  });
}

function emitGroupsToUser(username) {
  const userGroups = getUserGroups(username).map((g) => ({
    ...g,
    memberDetails: enrichGroupMembers(g)
  }));
  findSocketIdsByUser(username).forEach((sockId) => {
    io.to(sockId).emit('groups-updated', userGroups);
  });
}

function broadcastGroupsToAllMembers(grp) {
  if (!grp || !Array.isArray(grp.members)) return;
  grp.members.forEach((m) => emitGroupsToUser(m));
}

const deliveryQueues = new Map();
function enqueueDelivery(queueKey, taskFn) {
  const prev = deliveryQueues.get(queueKey) || Promise.resolve();
  const next = prev.then(taskFn).catch(() => {});
  deliveryQueues.set(queueKey, next);
  return next;
}

io.on('connection', (socket) => {
  let currentUsername = null;
  let currentCanonKey = null;

  socket.emit('app-version', { version: APP_VERSION });

  socket.on('register-or-join', ({ username, lang, deviceToken, isRename, oldUsername }) => {
    const rawNick = String(username || '').trim();
    if (!rawNick) return;

    const canonKey = normalizeCanonicalNick(rawNick);
    if (!canonKey) return;

    const existing = usersRegistry[canonKey];

    if (existing && existing.deviceToken && deviceToken && existing.deviceToken !== deviceToken) {
      socket.emit('nickname-rejected', {
        reason: 'NICKNAME_TAKEN',
        existingName: existing.displayName
      });
      return;
    }

    if (isRename && oldUsername) {
      const oldCanon = normalizeCanonicalNick(oldUsername);
      if (oldCanon && oldCanon !== canonKey && usersRegistry[oldCanon] && usersRegistry[oldCanon].deviceToken === deviceToken) {
        delete usersRegistry[oldCanon];
      }
    }

    usersRegistry[canonKey] = {
      displayName: rawNick,
      deviceToken: deviceToken || (existing?.deviceToken) || ('dev_' + Date.now()),
      lang: (lang && lang !== 'Russian') ? lang : (existing?.lang || 'Ukrainian'),
      lastActive: Date.now(),
      blockedList: existing?.blockedList || []
    };
    saveUsersRegistry();

    currentUsername = rawNick;
    currentCanonKey = canonKey;
    activeSockets[socket.id] = { username: currentUsername, canonKey };

    if (lang && lang !== 'Russian') {
      setUserLanguageSafe(currentUsername, lang);
    } else if (!userLanguages[canonKey]) {
      setUserLanguageSafe(currentUsername, 'Ukrainian');
    }

    socket.emit('registration-confirmed', {
      username: currentUsername,
      lang: userLanguages[canonKey] || 'Ukrainian',
      version: APP_VERSION
    });
    socket.emit('sync-customizations', userCustomizations);
    emitGroupsToUser(currentUsername);
    deliverPendingMessages(socket, currentUsername);
    broadcastUsers();
  });

  socket.on('join', ({ username, lang, deviceToken }) => {
    const rawNick = String(username || '').trim();
    if (!rawNick) return;
    const canonKey = normalizeCanonicalNick(rawNick);
    const existing = usersRegistry[canonKey];

    if (existing && existing.deviceToken && deviceToken && existing.deviceToken !== deviceToken) {
      socket.emit('nickname-rejected', {
        reason: 'NICKNAME_TAKEN',
        existingName: existing.displayName
      });
      return;
    }

    if (!existing) {
      usersRegistry[canonKey] = {
        displayName: rawNick,
        deviceToken: deviceToken || ('dev_' + Date.now()),
        lang: (lang && lang !== 'Russian') ? lang : 'Ukrainian',
        lastActive: Date.now(),
        blockedList: []
      };
      saveUsersRegistry();
    } else {
      existing.lastActive = Date.now();
      saveUsersRegistry();
    }

    currentUsername = rawNick;
    currentCanonKey = canonKey;
    activeSockets[socket.id] = { username: currentUsername, canonKey };

    if (lang && lang !== 'Russian') {
      setUserLanguageSafe(currentUsername, lang);
    }

    socket.emit('sync-customizations', userCustomizations);
    emitGroupsToUser(currentUsername);
    deliverPendingMessages(socket, currentUsername);
    broadcastUsers();
  });

  socket.on('delete-account', ({ username, deviceToken }) => {
    const canonKey = normalizeCanonicalNick(username || currentUsername);
    if (!canonKey || !usersRegistry[canonKey]) return;
    if (!deviceToken || usersRegistry[canonKey].deviceToken === deviceToken) {
      delete usersRegistry[canonKey];
      delete userLanguages[canonKey];
      saveUsersRegistry();
      saveUserLanguages();
    }
  });

  socket.on('request-offline-messages', (username) => {
    if (username) deliverPendingMessages(socket, username);
  });

  socket.on('update-language', (lang) => {
    if (currentUsername && lang && lang !== 'Russian') {
      setUserLanguageSafe(currentUsername, lang);
      getUserGroups(currentUsername).forEach((g) => broadcastGroupsToAllMembers(g));
    }
  });

  socket.on('subscribe-push', ({ username, subscription }) => {
    if (username && subscription) {
      pushState.subscriptions[normalizeCanonicalNick(username)] = subscription;
      savePushState();
    }
  });

  socket.on('update-customization', ({ targetName, color, avatar }) => {
    if (!targetName) return;
    userCustomizations[targetName] = { color, avatar };
    io.emit('sync-customizations', userCustomizations);
  });

  socket.on('add-contact', (targetName) => {
    socket.emit('sync-customizations', userCustomizations);
    if (!currentUsername || !targetName) return;
    const targetCanon = normalizeCanonicalNick(targetName);
    const senderCanon = normalizeCanonicalNick(currentUsername);
    const targetRec = usersRegistry[targetCanon];

    if (targetRec && Array.isArray(targetRec.blockedList) && targetRec.blockedList.includes(senderCanon)) {
      const targetSockets = findSocketIdsByUser(targetName);
      if (targetSockets.length > 0) {
        targetSockets.forEach((sid) => {
          io.to(sid).emit('contact-add-request', {
            fromUser: currentUsername,
            fromLang: userLanguages[senderCanon] || 'Ukrainian'
          });
        });
      } else {
        const cleanTarget = targetName.toLowerCase().trim();
        if (!offlineMessages[cleanTarget]) offlineMessages[cleanTarget] = [];
        offlineMessages[cleanTarget].push({
          type: 'contact-add-request',
          fromUser: currentUsername,
          fromLang: userLanguages[senderCanon] || 'Ukrainian',
          timestamp: Date.now()
        });
        saveOfflineMessages();
      }
    }
  });

  socket.on('remove-contact-block', ({ targetName }) => {
    if (!currentCanonKey || !targetName) return;
    const targetCanon = normalizeCanonicalNick(targetName);
    if (!usersRegistry[currentCanonKey]) {
      usersRegistry[currentCanonKey] = {
        displayName: currentUsername,
        deviceToken: 'dev_' + Date.now(),
        lang: 'Ukrainian',
        lastActive: Date.now(),
        blockedList: []
      };
    }
    const bl = usersRegistry[currentCanonKey].blockedList || [];
    if (!bl.includes(targetCanon)) {
      bl.push(targetCanon);
      usersRegistry[currentCanonKey].blockedList = bl;
      saveUsersRegistry();
    }
  });

  socket.on('respond-contact-request', ({ fromUser, allow }) => {
    if (!currentCanonKey || !fromUser) return;
    const fromCanon = normalizeCanonicalNick(fromUser);
    if (allow && usersRegistry[currentCanonKey]) {
      usersRegistry[currentCanonKey].blockedList = (usersRegistry[currentCanonKey].blockedList || []).filter((c) => c !== fromCanon);
      saveUsersRegistry();
    }
    findSocketIdsByUser(fromUser).forEach((sid) => {
      io.to(sid).emit('contact-request-result', {
        byUser: currentUsername,
        allowed: !!allow
      });
    });
  });

  socket.on('create-group', ({ groupName, creator, members }) => {
    const cleanName = String(groupName || '').trim();
    const creatorName = String(creator || currentUsername || '').trim();
    if (!cleanName || !creatorName) return;

    const initialMembers = [creatorName];
    if (Array.isArray(members)) {
      members.forEach((m) => {
        const cleanM = String(m || '').trim();
        if (cleanM && !initialMembers.some((x) => normalizeCanonicalNick(x) === normalizeCanonicalNick(cleanM))) {
          initialMembers.push(cleanM);
        }
      });
    }

    const groupId = 'grp_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
    groupsState[groupId] = {
      id: groupId,
      name: cleanName,
      creator: creatorName,
      members: initialMembers,
      createdAt: Date.now()
    };
    saveGroupsState();
    broadcastGroupsToAllMembers(groupsState[groupId]);
  });

  socket.on('join-group', ({ groupId, username: memberName }) => {
    const cleanMember = String(memberName || currentUsername || '').trim();
    const grp = groupsState[groupId];
    if (!grp || !cleanMember) return;
    if (!grp.members.some((m) => normalizeCanonicalNick(m) === normalizeCanonicalNick(cleanMember))) {
      grp.members.push(cleanMember);
      saveGroupsState();
    }
    broadcastGroupsToAllMembers(grp);
  });

  socket.on('group-add-member', ({ groupId, memberName }) => {
    const grp = groupsState[groupId];
    const cleanMember = String(memberName || '').trim();
    if (!grp || !cleanMember) return;
    if (!grp.members.some((m) => normalizeCanonicalNick(m) === normalizeCanonicalNick(cleanMember))) {
      grp.members.push(cleanMember);
      saveGroupsState();
    }
    broadcastGroupsToAllMembers(grp);
  });

  socket.on('group-remove-member', ({ groupId, memberName }) => {
    const grp = groupsState[groupId];
    const targetCanon = normalizeCanonicalNick(memberName);
    if (!grp || !targetCanon) return;
    grp.members = grp.members.filter((m) => normalizeCanonicalNick(m) !== targetCanon);
    if (grp.members.length === 0) {
      delete groupsState[groupId];
    } else {
      broadcastGroupsToAllMembers(grp);
    }
    saveGroupsState();
    emitGroupsToUser(memberName);
  });

  socket.on('speaking-status', ({ recipient, isGroup, isSpeaking, speaker }) => {
    const speakerName = String(speaker || currentUsername || '').trim();
    if (!speakerName || !recipient) return;
    const speakerCanon = normalizeCanonicalNick(speakerName);
    const speakerLang = userLanguages[speakerCanon] || 'Ukrainian';

    if (isGroup && groupsState[recipient]) {
      const grp = groupsState[recipient];
      grp.members.forEach((member) => {
        findSocketIdsByUser(member).forEach((sockId) => {
          io.to(sockId).emit('speaking-status', {
            groupId: grp.id,
            speaker: speakerName,
            speakerLang,
            isSpeaking: !!isSpeaking
          });
        });
      });
    } else {
      findSocketIdsByUser(recipient).forEach((sockId) => {
        io.to(sockId).emit('speaking-status', {
          speaker: speakerName,
          speakerLang,
          isSpeaking: !!isSpeaking
        });
      });
    }
  });

  async function deliverToSingleRecipient(recipientName, senderName, senderLang, rawInputText, groupMeta = null) {
    const cleanRecipient = String(recipientName || '').toLowerCase().trim();
    const canonRecipient = normalizeCanonicalNick(recipientName);
    if (!cleanRecipient) return null;

    if (!groupMeta) {
      const targetRec = usersRegistry[canonRecipient];
      const senderCanon = normalizeCanonicalNick(senderName);
      if (targetRec && Array.isArray(targetRec.blockedList) && targetRec.blockedList.includes(senderCanon)) {
        const targetSockets = findSocketIdsByUser(recipientName);
        if (targetSockets.length > 0) {
          targetSockets.forEach((sid) => {
            io.to(sid).emit('contact-add-request', {
              fromUser: senderName,
              fromLang: senderLang,
              pendingText: rawInputText
            });
          });
        }
        return null;
      }
    }

    let recipientLang = userLanguages[canonRecipient] || userLanguages[cleanRecipient];
    if (!recipientLang) {
      recipientLang = (senderLang === 'Ukrainian') ? 'English' : 'Ukrainian';
    }

    const { polishedOriginal, translatedText } = await polishAndTranslate(rawInputText, recipientLang, senderLang);

    const payload = {
      id: Date.now() + '_' + Math.random().toString(36).slice(2, 7),
      sender: senderName,
      senderLang,
      targetLang: recipientLang,
      recipient: recipientName,
      groupId: groupMeta ? groupMeta.id : null,
      groupName: groupMeta ? groupMeta.name : null,
      text: translatedText,
      originalText: polishedOriginal,
      timestamp: Date.now()
    };

    const recipientSocketIds = findSocketIdsByUser(recipientName);

    if (recipientSocketIds.length > 0) {
      recipientSocketIds.forEach((sockId) => io.to(sockId).emit('incoming-message', payload));
    } else {
      if (!offlineMessages[cleanRecipient]) offlineMessages[cleanRecipient] = [];
      offlineMessages[cleanRecipient].push(payload);
      saveOfflineMessages();
    }

    const pushSub = pushState.subscriptions[canonRecipient] || pushState.subscriptions[cleanRecipient];
    if (pushSub) {
      const unreadTotal = (offlineMessages[cleanRecipient]?.length) || 1;
      const pushTitle = groupMeta ? `${groupMeta.name} · ${senderName}` : senderName;
      const pushPayload = JSON.stringify({
        title: pushTitle,
        body: translatedText,
        tag: groupMeta ? `habla-grp-${groupMeta.id}` : `habla-${senderName.toLowerCase()}`,
        unreadCount: unreadTotal,
        sound: '/mixkit-retro-game-notification-212.wav',
        url: '/'
      });
      webpush.sendNotification(pushSub, pushPayload).catch(() => {});
    }

    return payload;
  }

  async function handleOutgoingMessage(data, rawInputText, socketEmitter) {
    if (!rawInputText || !rawInputText.trim()) return;
    const senderName = String(data.sender || currentUsername || 'Habla').trim();
    const cleanSenderKey = senderName.toLowerCase();
    const canonSenderKey = normalizeCanonicalNick(senderName);

    if (data.senderLang && data.senderLang !== 'Russian') {
      setUserLanguageSafe(senderName, data.senderLang);
    }

    const senderLang = userLanguages[canonSenderKey] || userLanguages[cleanSenderKey] ||
      ((data.senderLang && data.senderLang !== 'Russian') ? data.senderLang : 'Ukrainian');

    if (data.isGroup && data.recipient && groupsState[data.recipient]) {
      const grp = groupsState[data.recipient];
      const queueKey = `group_${grp.id}`;
      await enqueueDelivery(queueKey, async () => {
        const recipients = grp.members.filter((m) => normalizeCanonicalNick(m) !== canonSenderKey);
        let firstSentPayload = null;
        for (const member of recipients) {
          const delivered = await deliverToSingleRecipient(
            member,
            senderName,
            senderLang,
            rawInputText,
            { id: grp.id, name: grp.name }
          );
          if (!firstSentPayload && delivered) firstSentPayload = delivered;
        }
        const echoPayload = firstSentPayload || {
          id: Date.now() + '_' + Math.random().toString(36).slice(2, 7),
          sender: senderName,
          senderLang,
          targetLang: senderLang,
          recipient: grp.id,
          groupId: grp.id,
          groupName: grp.name,
          text: rawInputText,
          originalText: rawInputText,
          timestamp: Date.now()
        };
        socketEmitter.emit('incoming-message', { ...echoPayload, isSent: true });
      });
      return;
    }

    const cleanRecipient = String(data.recipient || '').toLowerCase().trim();
    const queueKey = `dm_${cleanRecipient}`;
    await enqueueDelivery(queueKey, async () => {
      const delivered = await deliverToSingleRecipient(data.recipient, senderName, senderLang, rawInputText, null);
      if (delivered) {
        socketEmitter.emit('incoming-message', { ...delivered, isSent: true });
      }
    });
  }

  socket.on('text-message', async (data) => {
    await handleOutgoingMessage(data, data.text, socket);
  });

  socket.on('voice-message', async (data) => {
    const transcribedText = await transcribeAudio(data.audio);
    if (!transcribedText) return;
    await handleOutgoingMessage(data, transcribedText, socket);
  });

  socket.on('disconnect', () => {
    const info = activeSockets[socket.id];
    delete activeSockets[socket.id];
    broadcastUsers();
    if (info && info.username) {
      getUserGroups(info.username).forEach((g) => broadcastGroupsToAllMembers(g));
    }
  });
});

function broadcastUsers() {
  const uniqueOnline = new Map();
  Object.values(activeSockets).forEach((info) => {
    if (info && info.username) {
      uniqueOnline.set(info.canonKey, {
        name: info.username,
        isOnline: true,
        lang: userLanguages[info.canonKey] || 'Ukrainian'
      });
    }
  });
  io.emit('update-users', Array.from(uniqueOnline.values()));
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Habla Mobile H2H server v${APP_VERSION} running on port ${PORT}`);
});
