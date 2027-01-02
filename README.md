<div align="center">

<img src="app/icon.png" width="96" alt="Keepbird icon">

# Keepbird

Saves your Messenger chats to your PC, so you can read, search and export them.

[**Download for Windows**](https://github.com/yohannzapata/keepbird/releases/download/v2.9/Keepbird-Setup.exe) · [All versions](https://github.com/yohannzapata/keepbird/releases)

</div>

![A saved group chat in Keepbird](docs/keepbird-chat.jpg)

- **Saves a whole chat**, up to the first message, with its photos, GIFs, stickers and replies. Run it again later and it only adds what's new.
- **Reads like Messenger.** Search it, jump to a date, or click a reply to see the message it answers.
- **Photos, videos, files and links** of a chat in one place. Click a photo to see it large, or go to where it was sent.
- **One file per chat.** Move the file somewhere else to take the chat out of Keepbird, and put it back to bring it in again.
- **Exports** to PDF, HTML, images, TXT, CSV or JSON.

![The photos of a chat, next to the chat](docs/keepbird-media.jpg)

![Splitting an export by month](docs/keepbird-export.jpg)

Long chats can be split by year, month, week or day, or automatically where the conversation went quiet. Tick only the parts you want.

## Install

1. Download the setup file above and open it. Made for Windows 11. Windows 10 should work too, but it isn't tested.
2. Windows may say it doesn't know the app, because the setup file isn't signed with a paid certificate. Choose **More info**, then **Run anyway**.
3. Sign in to Messenger once, inside the app.

Making PDFs also needs Chrome or Edge, and Windows comes with Edge.

## Using it

- **Save a chat:** click the download arrow on the left, open a chat and click **Save this chat**. It scrolls up by itself until the first message.
- **Get new messages** later with the button at the top. Nothing is saved twice.
- **Go up / Go down** saves from where you are in the chat. Anything that was missing is put back in its place.
- **Take a chat out:** the folder button opens the folder with its `.data` file. Move the file away and the chat leaves Keepbird. Put it back and it returns.
- **Closing the window** keeps it running by the clock. **Turn off** stops it.

## Updates

Keepbird looks for a new version when it starts and every 6 hours, or when you click the round arrow on the left. It's installed by itself while you're not using the app. If the window is open, the button turns green instead. Updates are signed, and the app refuses anything that isn't.

## Privacy

- Chats, photos and your sign-in stay on your PC, in `%LOCALAPPDATA%\Keepbird`. There is no server and no tracking.
- It connects only to Messenger, and to GitHub to look for updates.
- Saved chats aren't locked. Anyone who can use your Windows account can open them.
- A `.data` file is an ordinary zip. Rename it to `.zip` to look inside without Keepbird.

## Good to know

- Messenger shows times only to the minute, so that's what gets saved.
- Photos, GIFs, stickers and videos are saved. Videos over 200 MB, and ones Messenger only streams, can't be: they show as a picture, and you play them in Messenger. Voice messages and attached files aren't saved: Keepbird lists them and shows where they were sent.
- While it scrolls, Keepbird also checks what it saved before, and fixes messages that were saved twice or not completely. The chat as it was before the first fix is kept inside its file.
- Edited messages show the new words with "Edited" above them. Click it to see the earlier words, if they were saved. Unsent messages that were already saved stay.
- Save only chats you're part of, and be careful with what others wrote to you.
- It reads Messenger's web page. If Meta changes it, Keepbird may need an update.

## For developers

| File | What it does |
| --- | --- |
| `keepbird.js` | Saves chats and runs the page, for this PC only |
| `reader.js` | Reads the Messenger page |
| `bundle.js` | The `.data` file format |
| `viewer/` | The app's page and the exports |
| `app/` | The window, the installer and the build script |
| `updater.js` | Finds, checks and installs updates |
| `publish.js` | Builds, signs and releases a new version |

Plain Node.js, HTML, CSS and JavaScript, with a C# window. There are no packages to install. With Node.js on your PC, this makes the setup file using the compiler that comes with Windows:

```powershell
.\app\build.cmd
```

Want to send messages at a set time? See [Tickbird](https://github.com/yohannzapata/tickbird).

Not made by, or connected to, Meta. Messenger is a trademark of Meta. Other parts used are listed in [THIRD-PARTY.md](THIRD-PARTY.md).
