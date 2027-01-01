# App Store

The dashboard's **Apps** page installs ready-made, self-hosted apps on your own machines.

1. Open **Apps** and choose one.
2. Keep or change its name. The name becomes part of the link.
3. Choose a machine. Ones without enough free memory are greyed out.
4. Select **Install**. When it is ready, **Open** takes you to it.

If Fleet generates a password, it is shown once, on that page. Installing and uninstalling need the admin or owner role.

## What an install creates

An app is an ordinary Fleet service in the `apps` project, so logs, restarts, rollbacks, backups and crash reports all work. Apps that need a database get a private one beside them, called `<name>-db`, which starts first. Generated passwords are kept in the fleet's secret store as `<NAME>_<KEY>`.

Apps that hold data are pinned to the machine you choose, because data does not move between machines.

## Uninstalling

**Uninstall** stops the app and its database and removes the link. The data stays on the machine: installing again with the same name on the same machine brings it back, with the same password. To remove the data as well, delete the app's Docker volumes on that machine.

## Before you share a link

- Apps have public links. Some give control to the first person who opens them, so finish their setup straight away. The install page says which.
- Umami starts with a fixed login. Change it as soon as you sign in.
- Excalidraw, IT-Tools and Adminer have no sign-in of their own.

## Agent version

Live updates, WebSockets and logins that set several cookies need agent 0.10.0 or newer on the machine running the app. Older agents keep serving ordinary pages.

## Adding an app

Apps are defined in `control-plane/src/apps/catalog.ts`. The image must publish linux/amd64 and linux/arm64, run with its default command, and keep its data under one directory. Pin a version, and do not add anything that would put an unauthenticated control panel on a public URL. Install it through the store and use it before sending the change.
