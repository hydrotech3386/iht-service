# iht-service

## Tests

Runs against the local Firebase emulators (demo project) with Telegram stubbed; nothing reaches the live project or Telegram.
Needs Node 22+, Java 21, the Firebase CLI and Google Chrome.

```
npm install --prefix functions
npm install --prefix tests
npm test --prefix tests
```

Optional variables: `FIREBASE_BIN`, `CHROME_BIN`, and `SCREENSHOT_DIR` (an existing folder outside the repo) to save screenshots.

To try the page by hand against running emulators, serve the repo on localhost and open it with `?emulator=1`.
