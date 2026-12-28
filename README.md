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

## Access

Roles live in the database at `users/<uid>/role`. Only `admin`, `salesman` and `technician` can use the app. New registrations are `pending` until an admin approves them in Manage Users, and can read nothing but their own record.

Storage rules cannot read the Realtime Database, so `syncRoleClaim` and `syncMyRole` copy an approved user's role into a `role` claim on their sign-in token, and `storage.rules` checks that. After a role is removed, a token already issued can still open files for up to an hour.

## Deploying

Do not run a plain `firebase deploy`: it would publish everything at once. In this order:

1. `firebase deploy --only functions`
2. Merge, so the new page is live.
3. `firebase deploy --only database` (earlier than step 2 breaks registration on the old page)
4. `firebase deploy --only storage`, once staff have reloaded the app. A page left open since before step 2 has no role claim, so its uploads would be refused until it is reloaded.

`storage.interim.rules` needs none of these steps. It closes `db-backups/` and anonymous access straight away; paste it into Firebase console → Storage → Rules until step 4 replaces it.
