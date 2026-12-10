const APP_PREFIX = "/PROPILOT/";
const APP_URL = self.location.origin + APP_PREFIX;

self.addEventListener("push", event => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch (_) {
    payload = { title: "PROPILOT", body: event.data ? event.data.text() : "Nouvelle demande" };
  }

  const title = payload.title || "Nouvelle notification PROPILOT";
  const options = {
    body: payload.body || "Une nouvelle demande nécessite votre attention.",
    icon: APP_PREFIX + "icon.svg",
    badge: APP_PREFIX + "icon.svg",
    tag: payload.tag || "propilot-notification",
    renotify: true,
    data: payload.data || { url: APP_URL }
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener("notificationclick", event => {
  event.notification.close();
  const targetUrl = new URL(event.notification.data?.url || APP_URL, self.location.origin).href;

  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of windows) {
      if (client.url.startsWith(APP_URL) && "focus" in client) {
        if ("navigate" in client) await client.navigate(targetUrl);
        return client.focus();
      }
    }
    return self.clients.openWindow(targetUrl);
  })());
});
