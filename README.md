# COID AI

COID AI is a private AI assistant that runs on your own computer. The model is downloaded once and then works with no usage limits, and your chats stay on your computer.

## Download

Get the newest version from the [download page](https://coidai.coidcompany.com/desktop) or from [Releases](../../releases/latest).

- **Windows 10 or 11:** ready. Download `COID-AI-Setup.exe` and open it.
- **Mac and Linux:** coming soon.

The installer is not signed yet, so Windows may show a "Windows protected your PC" notice the first time. Choose **More info**, then **Run anyway**.

## What you need

- 4 GB of memory or more. A graphics card makes answers faster but is not needed.
- Free disk space for a model: from 1.3 GB to 7.2 GB. The app suggests one that fits your computer.

## What it can do

- **Chat.** Ask anything. It can search the web by itself when a fact may have changed, and then shows the pages it used.
- **Connectors.** Link it to services such as Notion or Linear, or add your own by pasting an address. It asks before using one.
- **Coding.** Pick one folder and it can read and edit the files there and run commands. It asks before every command and before deleting a file, and file edits can be undone.
- **Your data.** Chats and models live on your computer. Uninstalling removes the app and everything it downloaded.
- **New versions.** When it opens, at most once a day, the app asks COID's server for the newest version number and shows a line when there is a newer one. Nothing about you or your chats is sent, and nothing is downloaded by itself. The server sees your internet address, as any website does.

A small local model makes mistakes: check its answers and its work.

## For developers

```
npm install
npm run dev
npm test
```

`npm run dist` builds the installer for the system you are on. Pushing a tag such as `v0.1.0` builds the installers and publishes them as that version's release.

The app reads the newest version number from `https://downloads.coidcompany.com/coid-ai/latest.json`. After the new Windows installer is on that server and its link works, put that installer's exact version (the one in `package.json`) in the file beside it, or nobody is told about it. Then open the address in a browser to check it: the app stays silent when the file is wrong.

```json
{ "windows": "0.2.0" }
```

Add `"mac"` and `"linux"` only once the download page offers those installers. To take a version back, write the earlier number; removing the file or the line leaves the notice in place. An app that has already read the new number shows it until it is opened a day or more later.
