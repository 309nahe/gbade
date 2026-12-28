# Publishing on the Web

Your game can run in a web browser, with nothing for players to install.
GBADE packages it as a small web page: the ROM, plus the same mGBA emulator
GBADE uses, compiled to WebAssembly. Upload it to [itch.io](https://itch.io)
and people can play it right on the game's page, on a computer or a phone.

## Export the game

In the IDE, choose **File → Export for Web…**. GBADE builds the game (if the
build fails, you see the errors as usual), asks where to save the ZIP, and
shows a notice with its path. Press **Play in browser** to try the game in
your own browser before you upload it.

From a terminal:

```sh
gbade export-web my-game
```

Either way you get two things in the project's `build/` folder:

| File | What it is |
|---|---|
| `build/<name>-web.zip` | the file to upload (`--out FILE.zip` saves it elsewhere) |
| `build/web/` | the same files, unzipped: open `index.html` to play |

The page has everything inside: it loads nothing from the internet and works
when you simply double-click `index.html`.

```text
index.html      the page
player.js       screen, sound, buttons, saves
gbade-core.js   the emulator (WebAssembly)
game.js         your ROM
LICENSES.txt    license notices for the emulator
```

## Put it on itch.io

1. On itch.io, choose **Upload new project**.
2. Set **Kind of project** to **HTML**.
3. Under **Uploads**, upload `<name>-web.zip` and tick **This file will be
   played in the browser**.
4. Under **Embed options**, set the viewport size. **960 × 640** shows the
   game 4 times bigger with sharp pixels; **720 × 480** is 3 times. Tick
   **Mobile friendly** if you want phone players, and **Fullscreen button**
   if you like (the player has its own as well).
5. Leave **SharedArrayBuffer support** off: the player does not need it.
6. Save, and open the page to play.

To update the game, export again and replace the uploaded ZIP.

Other sites that host HTML5 games (Newgrounds, GitHub Pages, your own
server) work the same way: they need the files of the ZIP, with
`index.html` at the top.

## How players play

Players click (or tap) the screen to start. Browsers only allow sound after
that first click.

| GBA button | Key | GBA button | Key |
|---|---|---|---|
| D-pad | arrow keys | L / R | A / S |
| A / B | X / Z | Start / Select | Enter / Backspace |

These are the keys GBADE uses by default. Game controllers work too, and on
phones and tablets on-screen buttons appear. The buttons at the top right
mute the sound, go fullscreen and show the controls.

## Saves

If your game saves (see [Saving the Game](09-saving.md)), the player keeps
the save in the browser, so players find their progress when they come back.
It is stored per game and per browser: clearing the browser's site data
erases it, and another computer starts fresh. If the browser blocks storage
(some private modes do), the game still plays and says that progress will not
be kept.

The save is named after the game's `name` in `gbade.toml`. Keep the same
name when you publish updates, and players keep their saves.

## Size

An exported game is about 250 KB zipped, plus your ROM. The emulator takes
about 800 KB of that before compression. The game runs at the GBA's real
speed, about 60 frames per second, on any recent browser.

## Licenses

The emulator inside the page is mGBA (Mozilla Public License 2.0), compiled
with Emscripten (MIT). `LICENSES.txt` in the export carries their notices and
where to get their source code: keep it with the game. Your own game stays
yours. See [Credits and Licenses](../CREDITS.md).
