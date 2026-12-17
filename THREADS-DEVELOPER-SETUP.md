# Social Cues Threads Developer Setup

Threads is treated as its own platform adapter in Social Cues.

## Local Social Cues Values

Local app URL:

```text
http://127.0.0.1:4177
```

OAuth redirect URI sent to Threads:

```text
https://socialcuesapp.com/api/oauth/threads/callback
```

This is the address to save under Valid OAuth Redirect URIs. Social Cues builds it from `THREADS_PUBLIC_APP_URL`, then `PUBLIC_APP_URL`, and uses `https://socialcuesapp.com` when those are missing or point at this computer. It does not follow the browser's address.

Social Cues status check:

```text
http://127.0.0.1:4177/api/oauth/threads/status
```

## Add To `.env`

```text
THREADS_APP_ID=
THREADS_APP_SECRET=
```

Do not put `THREADS_APP_SECRET` in browser code or chat.

## Current Backend State

Social Cues starts the Threads login, exchanges the return code for a long-lived token, stores that token encrypted, and refreshes it before it expires. The Threads dashboard must whitelist the redirect URI above, with Client OAuth Login and Web OAuth Login turned on.
