// サービスワーカー（ホーム画面に追加するためのもの）。
// 会話や API は扱わず、キャッシュもしない（古い画面が残るのを避ける。常にブリッジから取る）。
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", () => {
  // 何もしない：ブラウザの通常の取得に任せる
});
