# PChatX

PChatX is a lightweight Matrix chat client. It has no PChatX-owned account or message server: users sign in with a Matrix account, and the selected homeserver provides authentication, sync, rooms, and encrypted message storage. New one-to-one chats are created as encrypted Matrix rooms.

## Create an account and run locally

1. Install Node.js 22 or later.
2. Create a Matrix account with a homeserver such as [Element](https://app.element.io/#/register). Complete any email verification the homeserver requires and save its recovery key.
3. In this folder, run `npm install`, then `npm run dev`.
4. Open the local URL printed by Vite. Enter the full Matrix ID (for example `@alice:matrix.org`), account password, and homeserver URL.
5. To test two accounts, create a second Matrix account and start a chat using its full Matrix ID.

PChatX does not receive or store the account password. It keeps the access token in the current browser tab's `sessionStorage` and encryption data in a per-account IndexedDB database. Only one PChatX tab per Matrix account can hold the crypto store lock at a time; sign out in the other tab first.

## Features

- Matrix account sign-in, synchronized rooms, unread counts, and message history.
- New one-to-one rooms are configured for Matrix end-to-end encryption. Sending is disabled in rooms that are not encrypted.
- Text, emoji, encrypted image/GIF attachments (up to 10 MB), display name, profile photo, and presence.
- A verification badge appears only when Matrix reports that the contact's cross-signing identity is verified. This is cryptographic verification, not government or real-world identity verification.
- No hard-coded demo accounts, sample conversations, or fake verification badges.

## Encryption and account recovery

PChatX uses `matrix-js-sdk` with its Rust/WASM crypto implementation and `matrix-encrypt-attachment` for media. Message content and attachment bytes in encrypted rooms are encrypted on the client. Matrix homeservers still see account IDs, room membership, and traffic metadata. Profile photos are uploaded as public Matrix profile media and are not end-to-end encrypted.

Device keys are stored in the browser's IndexedDB. Clearing browser data or losing this device can make old messages unreadable unless the Matrix account has a working key backup/recovery setup. Configure and test key backup/recovery with your Matrix provider (for example, in Element) before relying on important conversations. Verify a contact's identity and your devices through Matrix before trusting sensitive chats.

This project has not undergone an independent security audit. It is an early client implementation, not a guarantee of production-grade security or availability. Matrix.org is a shared community homeserver, not a PChatX-managed service; registration, usage limits, and policies apply. Choose a homeserver you trust for real deployment.

## Free deployment with Cloudflare Pages

Cloudflare Pages hosts the static PChatX frontend. Matrix accounts and message service remain on the homeserver selected by each user.

1. Create a GitHub repository and publish this project. In VS Code, use **Source Control → Initialize Repository**, commit the files, then **Publish to GitHub**.
2. Sign in to [Cloudflare](https://dash.cloudflare.com/) and open **Workers & Pages → Create application → Pages → Import an existing Git repository**.
3. Select the repository and configure:
   - Production branch: `main`
   - Build command: `npm run build`
   - Build output directory: `dist`
4. Save and deploy. Cloudflare provides a `*.pages.dev` HTTPS address. Open it and sign in with a Matrix account.
5. To use a custom domain later, add it in the Pages project settings and follow Cloudflare's DNS instructions.

No Supabase secret or server key is needed. The Matrix homeserver URL is user-selectable; never add a homeserver admin token or Matrix access token to source code or deployment settings. Cloudflare Pages and Matrix homeserver free plans have their own limits and can change.

## Build

Run `npm run build`. The deployable static site is written to `dist/`; Cloudflare Pages serves the security headers in `public/_headers`.
