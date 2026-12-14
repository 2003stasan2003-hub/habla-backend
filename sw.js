self.addEventListener('push', function (event) {
    if (!event.data) return;

    let data = {};
    try {
        data = event.data.json();
    } catch (e) {
        data = { title: 'Habla Mobile', body: event.data.text() };
    }

    const title = data.title || 'Habla Mobile';
    const count = data.unreadCount || 1;

    const options = {
        body: data.body || 'Нове повідомлення',
        icon: '/icon.png',
        badge: '/icon.png',
        tag: data.tag || 'habla-msg',
        renotify: true,
        sound: data.sound || '/mixkit-retro-game-notification-212.wav',
        data: { url: data.url || '/', sender: title }
    };

    const promises = [self.registration.showNotification(title, options)];
    if (self.navigator && 'setAppBadge' in self.navigator) {
        promises.push(self.navigator.setAppBadge(count).catch(() => {}));
    }

    event.waitUntil(Promise.all(promises));
});

self.addEventListener('message', function (event) {
    if (!event.data) return;
    if (event.data.type === 'SET_BADGE') {
        const count = Math.max(0, Number(event.data.count) || 0);
        if (self.navigator && 'setAppBadge' in self.navigator) {
            event.waitUntil(
                (count > 0 ? self.navigator.setAppBadge(count) : self.navigator.clearAppBadge()).catch(() => {})
            );
        }
    }
});

self.addEventListener('notificationclick', function (event) {
    event.notification.close();
    event.waitUntil(
        clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (clientList) {
            for (let i = 0; i < clientList.length; i++) {
                let client = clientList[i];
                if ('focus' in client) {
                    client.postMessage({ type: 'SYNC_OFFLINE' });
                    return client.focus();
                }
            }
            if (clients.openWindow) {
                return clients.openWindow('/');
            }
        })
    );
});
