// Phoenix LiveView socket wiring. The vendor scripts (phoenix.min.js
// and phoenix_live_view.min.js) are loaded as separate <script> tags
// before this file. They expose window.Phoenix and window.LiveView.
//
// Without this, the browser renders the static server-side HTML but
// never opens the websocket — so PubSub subscriptions, timers, and
// live updates never fire. That was the "stale Floor" bug: age
// column showed "1m fresh" forever because connected?(socket) was
// always false.

let csrfToken = document
  .querySelector("meta[name='csrf-token']")
  .getAttribute("content");

let liveSocket = new window.LiveView.LiveSocket("/live", window.Phoenix.Socket, {
  params: { _csrf_token: csrfToken },
  longPollFallbackMs: 2500,
});

liveSocket.connect();

window.liveSocket = liveSocket;
console.log("crew board live");
