# json_parser

A fast, colourful JSON viewer and mini API client that runs entirely in the browser.

**Live:** https://muhammedayman.github.io/json_parser/

## Features

- **Tolerant parsing** — accepts plain JSON, JSON wrapped in quotes (`'{"a": 1}'`), JSON-encoded strings
  (`"{\"a\": 1}"`), escaped JSON (`{\"type\": \"CHILD\"}`), Python dicts (`{'ok': True, 'x': None}`),
  comments and trailing commas. Shows exactly which fixes were applied.
- **Nested JSON strings** — string values that contain JSON are expanded into real objects (toggle).
- **Tree view** — expand / collapse every object and array (`{ ↔ 3 ↦ }` when collapsed), rainbow brackets,
  colour-coded keys / strings / numbers / booleans / null, Expand all / Collapse all (Shift+click a node to expand it fully).
- **Search** keys, values or both — matches are highlighted and revealed; Enter / Shift+Enter to step through.
- **JSONPath filter** (like Insomnia): `$..key`, `$.list[*].name`, `$..[?(@.rate > 10)]`, `$..[?(@.name =~ /usd/i)]`,
  slices, unions and script indexes. Hover any line and click **Filter** to use its path.
- **Copy path / copy value** on every line; click a key to copy its JSONPath.
- **API client** — enter a URL, pick a method, add params, headers, Bearer / Basic auth and a body, then **Send**.
  The response appears in the same viewer with status, time, size and headers.
  Leave the URL empty and the button simply parses the input.
- **Saved requests** (the **Saved** button, or `Ctrl + S`) — store the request (method, URL, params, headers,
  body, JSONPath filter) together with its response / output, and open it again later:
  - **This computer** — pick a folder once and files are read and written there as `.json`
    (Chrome / Edge on desktop). Pick your Google Drive, OneDrive or Dropbox folder to sync them to the cloud.
  - **GitHub Gist** — paste your own GitHub token (classic, `gist` scope); each request is saved as a secret gist
    in *your* account. Open any gist link someone shares with you.
  - **File** — download / open `.json` files in any browser, or drop a file anywhere on the page.
  - "Include all data" — untick it to save **only the parsed result**; the name then defaults to `<name>_parsed`
    (you can change it).
  - Open a JSON file from the folder and a **Save result to folder** button appears: it saves the parsed result as
    `<file>_parsed.json` (editable name), optionally with all data.
  - "Leave out auth secrets" (on by default) saves Bearer tokens, passwords and headers such as
    `Authorization`, `Cookie` and `X-Api-Key` empty; when loading, your own values in this browser are kept.
- Beautify, Minify, Unescape, Escape, Raw view, Copy and Download.
- Everything is saved in your browser's localStorage; nothing is sent anywhere except the API you call.

## Calling APIs from the browser

Requests are made by your browser, so the API must allow CORS for `https://muhammedayman.github.io`
(for Django: `django-cors-headers`). `http://localhost` / `127.0.0.1` APIs work from the HTTPS page in
Chromium-based browsers; other plain-`http://` URLs are blocked as mixed content. Browsers do not allow a body on `GET`.

## Run locally

No build step — open `index.html`, or serve the folder:

```bash
python -m http.server 5173
```

## Keyboard

- `Ctrl + Enter` — parse / send
- `Ctrl + S` — open the Saved panel / save
- `Enter` / `Shift + Enter` in search — next / previous match
- `Esc` in search or filter — clear
