# Getting started with Primum

This page takes you from an empty computer to your first Thread in Primum. A Thread is one task that one coding Agent does on its own branch. Follow the steps in order. Each step tells you what you see when it works.

You need about 30 minutes. You do not need to know git commands.

## 1. Get access to the Primum repo

Primum is shared through a private GitHub repo, `Guilherme1612/primum`. Its releases and updates come from that repo.

1. Make a GitHub account at <https://github.com/signup> if you do not have one.
2. Send your GitHub user name to Guilherme. Ask him for read access to `Guilherme1612/primum`.
3. Open the email from GitHub and accept the invitation.

You see the repo when you open <https://github.com/Guilherme1612/primum> in your browser.

## 2. Install git and gh

Primum uses `git` for every git step. It uses `gh`, the GitHub command-line program, to find updates and to open pull requests.

Open a terminal. On Windows, open **Terminal** or **PowerShell** from the Start menu. Then run the commands for your system.

On Windows:

```
winget install --id Git.Git -e --source winget
winget install --id GitHub.cli --source winget
```

On macOS:

```
xcode-select --install
brew install gh
```

On Linux, install git with your package manager, for example `sudo apt-get install git` on Debian or Ubuntu. Install `gh` with the steps at <https://github.com/cli/cli/blob/trunk/docs/install_linux.md>. A plain `sudo apt install gh` works only after you add the GitHub package source that those steps give.

Close the terminal and open a new one, so that it finds the new programs. Then check them:

```
git --version
gh --version
```

Each command prints a version number.

## 3. Sign in to GitHub with gh

1. Run `gh auth login`.
2. Answer its questions. Pick **GitHub.com**, and **Login with a web browser**.
3. Copy the one-time code that `gh` shows.
4. Press Enter. Your browser opens.
5. Paste the code in the browser and approve.

You can also do this later from the Tool check: the **Sign in** button runs the same `gh auth login`.

Then check that your account can read the repo:

```
gh repo view Guilherme1612/primum
```

You see the repo name and its description. If you see "Could not resolve to a Repository", your access is not ready yet. Go back to step 1.

## 4. Install an Agent

An Agent is a coding agent program from its vendor. Primum starts it and watches it. It never replaces it. Install at least one Agent. Claude Code is the one with the most support in Primum: its Threads have the Chat view.

Claude Code. On Windows, run this in PowerShell:

```
irm https://claude.ai/install.ps1 | iex
```

On macOS and Linux:

```
curl -fsSL https://claude.ai/install.sh | bash
```

Codex, on every system:

```
npm install -g @openai/codex
```

OpenCode, on every system:

```
npm install -g @opencode/cli
```

Primum needs OpenCode 2.4 or newer. The old package `opencode-ai` installs OpenCode 1, which Primum does not run. To move from OpenCode 1 to 2, run the same `npm` command: `opencode upgrade` stays on OpenCode 1. On Windows, OpenCode's own page offers a zip download and does not name npm, so the npm command is not checked there.

The `npm` commands need Node.js. Get it from <https://nodejs.org> if `node --version` prints nothing.

You do not sign in to the Agent now. The Agent asks you to sign in the first time it runs in a Thread.

## 5. Install Primum

Download the newest release with `gh`. On Windows:

```
gh release download --repo Guilherme1612/primum --pattern "Primum-Setup-*.exe"
```

On macOS, use `--pattern "*-mac-arm64.zip"` for an Apple chip, or `--pattern "*-mac-x64.zip"` for an Intel chip. On Linux, use `--pattern "*.AppImage"`.

You can also download the file from the **Releases** page of the repo in your browser.

Then install it:

- **Windows.** Run the `.exe` file. Primum installs and starts. Windows can show "Windows protected your PC", because Primum has no code signing certificate. If you see it, click **More info**, then click **Run anyway**. Windows asks only the first time.
- **macOS.** Unzip the file and move **Primum** to the **Applications** folder. Open it. macOS says that it cannot check the app. Click **Done**. Open **System Settings**, then **Privacy & Security**. Find the line about Primum and click **Open Anyway**. Enter your password. macOS asks only the first time.
- **Linux.** Make the file a program with `chmod +x Primum-*.AppImage`. Then run it.

## 6. Fix what the Tool check shows

The first time Primum starts, before you add a project, it opens the **Tool check**. It opens it by itself only that once. It has one row for git, one for `primum`, one for each Agent, and one for `gh`. Each row shows the version Primum found, a state, and a fix when the state is not **Ready**. The Tool check never stops you. You can use the rest of Primum while a row is not ready.

Fix each row that is not **Ready**:

- **Missing.** The row shows the install command. Click **Copy**, paste the command into a terminal, and run it. Then click **Check again**.
- **Too old** (red). The Agent is older than Primum can watch. The row shows the update command. Run it, then click **Check again**. New thread shows an Agent that is too old as **(too old)**, with the reason under it, and you cannot pick it.
- **Signed out.** Click **Sign in**. A terminal opens under the row and runs the program's own sign-in. Answer its questions there, then click **Check again**. Click **Close** to hide the terminal. The `gh` row is also **Signed out** when your account cannot read `Guilherme1612/primum`. Then go back to step 1. When `gh` cannot reach github.com, the row shows the cause that `gh` gives, such as no internet connection.
- **Not on the PATH.** The `primum` command works in every terminal inside Primum. To use it in your other terminals too, click **Add primum to my PATH** on Windows, then open a new terminal. If your PATH is not stored as text, Primum leaves it as it is and tells you to add the folder by hand in the Windows settings for environment variables. On macOS and Linux the row shows a line instead. Click **Copy** and add the line to your shell profile, such as `~/.zshrc` or `~/.bashrc`. This step is optional.

**Check all again** at the top reads every row again.

The `az` row shows only after you add a project that is on Azure DevOps. See [Azure DevOps projects](#azure-devops-projects).

To open the Tool check again later, press Ctrl+K (Cmd+K on macOS), type `Tool check`, and press Enter.

## 7. Add your first project

A Project is a folder that you already cloned. Primum does not clone for you.

1. If you have no clone yet, clone the repo in a terminal, for example `gh repo clone <owner>/<repo>`.
2. In Primum, click **+** at the bottom of the project bar on the left.
3. Pick the clone folder.

The project shows in the project bar and in the sidebar. If Primum says that it cannot reach the remote, sign in to git the usual way for that host, then try again.

## 8. Start your first Thread

1. In the sidebar, click **+** next to the project name.
2. Type a title, for example `Explain the folder structure`.
3. Pick the Agent.
4. Leave **Base branch** and **Branch** as they are.
5. Click **Start**.

Primum makes a new folder for the Thread, a git worktree on a new branch, and starts the Agent in it. Your own clone does not change.

The first time an Agent runs, it shows its own sign-in and its own questions in the **Terminal view**. Answer them there. Claude Code also asks whether you trust the folder.

The sidebar mark tells you the state of each Thread: a spinner while the Agent works, a green check when it finishes its turn, and a red triangle when it needs you.

You now have a working Thread.

## Codex: trust Primum's hooks once

Primum passes its hooks to Codex each time Codex starts. Codex skips them until you trust them. Until then, a Codex Thread shows "Codex skips Primum's hooks until you trust them: type /hooks."

1. Open a Codex Thread.
2. Type `/hooks` in Codex.
3. Trust the Primum hooks.

You do this once. The trust holds for every later Codex Thread.

## OpenCode: the note line

OpenCode has no start option for Primum's short note to the Agent. So the first time you start an OpenCode Thread, Primum adds one `instructions` line to your global OpenCode config. The line points to `opencode-note.md` in the Primum folder. Primum tells you once when it adds the line.

If you remove the line, Primum does not add it again. If the Agent does not know about `primum`, run `opencode service restart`, so that OpenCode reads the line.

## Azure DevOps projects

Pull requests on Azure DevOps need the Azure CLI with its `azure-devops` extension.

1. Install the Azure CLI. On Windows, run `winget install --exact --id Microsoft.AzureCLI`. On macOS, run `brew update && brew install azure-cli`. On Debian or Ubuntu, run `curl -fsSL 'https://azurecliprod.blob.core.windows.net/$root/deb_install.sh' | sudo bash`.
2. Run `az extension add --name azure-devops`. When the extension is missing, the `az` row shows this command with **Copy**.
3. Sign in in the way your company allows. Use `az login` with your work account (the **Sign in** button of the `az` row runs it), or `az devops login --organization https://dev.azure.com/<organization>` with a personal access token.

Primum checks only that it can read the organization of the project. It does not care how you signed in.

## Settings

Your settings are in `settings.json` in the Primum folder (see the next section). You can edit the file by hand while Primum runs.

To start with a teammate's settings, copy their `settings.json` into your Primum folder before the first start. All three keys are personal:

| Key | What it sets | After a copy |
| --- | --- | --- |
| `promptBox` | Where you write to the Agent in the Chat view: `dock` or `line`. | Keep or change it, as you like. |
| `worktreeFolder` | The folder for new Thread worktrees. | Delete it, or change it to a folder on your computer. |
| `logLevel` | `info`, or `debug` for more detail in the log. | Set it back to `info`. |

## What Primum changes on your computer

The Tool check shows the same list.

- It makes the Primum folder, `.primum` in your home folder. It holds your settings, the projects and threads, the logs, the Thread worktrees, and the `primum` program. If the `PRIMUM_HOME` variable names another folder, Primum uses that folder.
- It passes its hooks and its note to each Agent when the Agent starts. It writes no Claude Code or Codex file.
- It adds one `instructions` line to your global OpenCode config, the first time you start an OpenCode Thread.
- It asks you to trust its hooks once in Codex's `/hooks` review.
- It changes your PATH only when you click **Add primum to my PATH**, on Windows. It adds the folder of the `primum` program to the end of your own PATH.
- If you set `worktreeFolder`, new Thread worktrees go in that folder.

Primum installs no program. It sends nothing from your computer by itself.
