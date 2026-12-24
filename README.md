# K2G: kDrive and OneDrive to Google Drive

A small Mac and Windows app with two copy jobs: a folder from Infomaniak kDrive into Google Drive, and a folder from a personal Microsoft OneDrive into Google Drive. Use one or both.

- For each job you choose the From folder, the To folder in Google Drive, and a Google Drive folder where its logs are saved.
- File and folder names are copied exactly, including all subfolders.
- A file that already exists in the same place in Google Drive is **left as it is**.
- Run it whenever you like (for example once a week). Only new files are copied.
- **K2G never deletes, moves, renames or overwrites anything**, in kDrive, OneDrive or Google Drive. It only reads kDrive and OneDrive (for OneDrive, the sign-in itself is read-only) and only adds to Google Drive. Anything that does not match is left as it is and listed for you under **Needs your attention** and in the log.

## Install

1. Open the [Actions tab](https://github.com/ShahabTn/K2G/actions), click the latest successful **Build K2G** run, and scroll to **Artifacts** (you must be signed in to GitHub).
2. Download **K2G-mac** (Apple Silicon and Intel) or **K2G-windows**, and unzip it.

The app is not signed with a paid Apple or Microsoft certificate, so the first start shows a warning:

- **Mac:** drag K2G to Applications and open it once. When macOS blocks it, go to **System Settings → Privacy & Security** and click **Open Anyway**.
- **Windows:** on the SmartScreen warning click **More info → Run anyway**.

## One-time setup

### kDrive token

1. Open [Infomaniak Manager → API tokens](https://manager.infomaniak.com/v3/ng/accounts/token/list) and create a token with the **drive** scope. If the token has an expiry date, you will need a new one after that date.
2. Find your **kDrive ID**: open kDrive in the browser. In an address like `.../kdrive/app/drive/123456/files/...` it is `123456`. You can paste the whole address into K2G.
3. In K2G, paste both under **kDrive** and click **Connect**.

### OneDrive (personal Microsoft account)

Like Google, Microsoft needs your own free "app registration" once. Only the ID is needed, no secret.

1. Open [Microsoft Entra → App registrations](https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade) and sign in with your Microsoft account. If Microsoft says you have no directory (tenant), it asks you to create a free one first, for example by signing up for a free Azure account. Do that, then come back to App registrations.
2. Click **New registration**. Name: `K2G`. Supported account types: **Personal Microsoft accounts only** (or the option that includes personal Microsoft accounts).
3. Redirect URI: choose the platform **Public client/native (mobile & desktop)** and enter `http://localhost`. Click **Register**.
4. Open **API permissions → Add a permission → Microsoft Graph → Delegated permissions**, tick **Files.Read.All**, and add it. (`User.Read` is usually there already; keep it.) Don't add any permission with *Write* in its name: K2G only needs to read.
5. On the **Overview** page copy the **Application (client) ID**.
6. In K2G, paste it under **OneDrive** and click **Sign in with Microsoft**. Your browser opens; sign in and accept. Microsoft shows that K2G may only read your files.

If K2G is not used for about 90 days, Microsoft ends the sign-in and you click **Sign in again**. Weekly use keeps it alive.

### Google Drive

Google has no simple copy-paste token, so you create your own "app key" once (free):

1. Go to the [Google Cloud console](https://console.cloud.google.com/) and create a project, for example `K2G`.
2. [Enable the Google Drive API](https://console.cloud.google.com/apis/library/drive.googleapis.com) for that project.
3. Open **Google Auth Platform**. Under **Branding** enter an app name and your email. Under **Audience** choose **External** (or **Internal** if you have Google Workspace and only use your own organisation).
4. **Important for External:** under **Audience** click **Publish app**, so the status is **In production**. While it says *Testing*, Google ends the sign-in after **7 days** and a weekly run would fail every time.
5. Under **Clients** choose **Create client → Desktop app**. Copy the **Client ID** and **Client secret** (the secret may be shown only once).
6. In K2G, paste both under **Google Drive** and click **Sign in with Google**. Your browser opens. Because this is your own unverified app, Google shows a warning: choose **Advanced → Go to K2G**, and allow Drive access.

## Weekly use

1. Open K2G. Your connections and folders are remembered.
2. Optionally click a job's **Check first** to see what would be copied, without changing anything.
3. Click the job's **Copy now** and leave the app open until it says **Done**. One job runs at a time. K2G first looks through all the folders, then shows one overall percentage while it copies.

Every run (including **Check first**) saves a text report in the Google Drive log folder you chose. **Open in Drive** shows that folder. K2G keeps no log files on your computer. If the report cannot be uploaded, for example with no internet, K2G says so on screen.

## Good to know

- "Already exists" means **same name in the same folder**. If you later edit a file in kDrive, the old copy in Google Drive stays. K2G reports it if the size changed; an edit that keeps exactly the same size is not noticed.
- If an upload arrives damaged, K2G keeps it and tells you. Remove that copy yourself to have it copied again.
- Renaming or moving something in kDrive makes it look new, so it is copied again. Deleting in kDrive deletes nothing in Google Drive.
- Infomaniak allows 60 API requests per minute, so K2G copies at most about 55 files a minute. A first run with thousands of files takes a while. You can cancel and continue later.
- Each file is downloaded to a temporary file and then uploaded, so you need free disk space for your largest file. Your internet connection carries every file twice.
- K2G asks the computer not to sleep while copying. Closing a laptop lid can still put it to sleep.
- Google limits uploads to 750 GB a day.
- OneNote notebooks in OneDrive are not files and cannot be downloaded; K2G lists them under **Needs your attention** each run.
- Folders others shared with you and that you added to your OneDrive are copied too.

## Your tokens

Tokens are stored only on your computer, encrypted with the macOS Keychain or Windows data protection. They are sent only to Infomaniak, Microsoft and Google. **Never put a token or client secret in this repository.**

The Google permission is full Drive access, because K2G has to browse your existing folders and see which files are already there.

## For developers

```bash
npm install
npm start        # run the app
npm test         # copy logic against local stand-in servers
npm run dist:mac # build on a Mac
npm run dist:win # build on Windows
```

Pushing a tag such as `v1.0.0` also publishes the installers as a GitHub Release.
