//! Export a game for the web: an HTML5 bundle that plays in a browser.
//!
//! The web player template (the repository's `web/` folder, copied to
//! `<resources>/web/` in packages) holds the page, the player script, the
//! emulator compiled to JavaScript (`gbade-core.js`, made by
//! `cargo xtask web-runtime`) and the licenses notice. An export copies them
//! next to a generated `game.js` holding the ROM:
//!
//! ```text
//! build/web/index.html     the page, with the game name filled in
//! build/web/player.js      the player
//! build/web/gbade-core.js  the emulator
//! build/web/LICENSES.txt   what the bundle contains, and under which licenses
//! build/web/game.js        window.GBADE_GAME = {"title": ..., "saveKey": ..., "rom": <base64>};
//! ```
//!
//! and zips those files, at the root of the ZIP, which is what itch.io expects
//! for an HTML5 game. Everything is plain files and scripts (no fetch), so the
//! folder also plays straight from the disk by opening `index.html`.

use crate::Project;
use base64::Engine as _;
use std::io::Write as _;
use std::path::{Path, PathBuf};

/// The files copied as-is from the template, `index.html` aside.
const COPIED: [&str; 3] = ["player.js", "gbade-core.js", "LICENSES.txt"];
/// The page; its `{{TITLE}}` placeholder is replaced by the game name.
const PAGE: &str = "index.html";
/// The generated file holding the game.
const GAME: &str = "game.js";

/// Why an export failed, in words meant for the user.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WebExportError(pub String);

impl std::fmt::Display for WebExportError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for WebExportError {}

/// What an export produced.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WebExport {
    /// The folder that plays in a browser (open `index` to play).
    pub dir: PathBuf,
    /// `dir/index.html`.
    pub index: PathBuf,
    /// The ZIP to upload.
    pub zip: PathBuf,
    /// Size of the ZIP, in bytes.
    pub zip_size: u64,
}

/// Where a project's web export folder goes: `build/web/`.
pub fn export_dir(project: &Project) -> PathBuf {
    project.build_dir().join("web")
}

/// The ZIP's default file name: `<slug>-web.zip`.
pub fn zip_name(project: &Project) -> String {
    format!("{}-web.zip", project.slug())
}

/// Export a built project: write `build/web/` from the ROM at
/// `project.rom_path()`, then zip it to `zip`.
pub fn export_project(project: &Project, template: &Path, zip: &Path) -> Result<WebExport, WebExportError> {
    let rom_path = project.rom_path();
    let rom = std::fs::read(&rom_path)
        .map_err(|e| WebExportError(format!("Cannot read the ROM {}: {e}. Build the project first.", rom_path.display())))?;
    let dir = export_dir(project);
    write_folder(template, &project.config.game.name, &project.slug(), &rom, &dir)?;
    let zip_size = zip_folder(&dir, zip)?;
    Ok(WebExport { index: dir.join(PAGE), dir, zip: zip.to_path_buf(), zip_size })
}

/// Check that `template` holds every file an export needs.
pub fn check_template(template: &Path) -> Result<(), WebExportError> {
    if !template.join("gbade-core.js").is_file() {
        return Err(WebExportError(format!(
            "This copy of GBADE was built without the web player: run `cargo xtask web-runtime` \
             (it creates gbade-core.js in {}).",
            template.display()
        )));
    }
    let missing: Vec<&str> = std::iter::once(PAGE).chain(COPIED).filter(|f| !template.join(f).is_file()).collect();
    if !missing.is_empty() {
        return Err(WebExportError(format!(
            "The web player template in {} is incomplete: {} missing.",
            template.display(),
            missing.join(", ")
        )));
    }
    Ok(())
}

/// Write the export folder `out` for the game `title` (shown on the page) whose
/// project slug is `slug` (it names the browser's save slot). Whatever `out`
/// held before is removed, so no stale file ends up in the ZIP.
pub fn write_folder(template: &Path, title: &str, slug: &str, rom: &[u8], out: &Path) -> Result<(), WebExportError> {
    check_template(template)?;
    if crate::paths::canonical(out) == crate::paths::canonical(template) {
        return Err(WebExportError(format!("Cannot export into the web player template itself ({}).", out.display())));
    }
    let io = |what: &str, p: &Path, e: std::io::Error| WebExportError(format!("Cannot {what} {}: {e}", p.display()));
    if out.exists() {
        std::fs::remove_dir_all(out).map_err(|e| io("clean", out, e))?;
    }
    std::fs::create_dir_all(out).map_err(|e| io("create", out, e))?;

    let page_src = template.join(PAGE);
    let page = std::fs::read_to_string(&page_src).map_err(|e| io("read", &page_src, e))?;
    let page = page.replace("{{TITLE}}", &html_escape(title));
    std::fs::write(out.join(PAGE), page).map_err(|e| io("write", &out.join(PAGE), e))?;
    for f in COPIED {
        std::fs::copy(template.join(f), out.join(f)).map_err(|e| io("copy", &template.join(f), e))?;
    }
    std::fs::write(out.join(GAME), game_js(title, slug, rom)).map_err(|e| io("write", &out.join(GAME), e))?;
    Ok(())
}

/// Escape text for HTML, in element content as well as in attribute values.
pub fn html_escape(text: &str) -> String {
    let mut s = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' => s.push_str("&amp;"),
            '<' => s.push_str("&lt;"),
            '>' => s.push_str("&gt;"),
            '"' => s.push_str("&quot;"),
            '\'' => s.push_str("&#39;"),
            c => s.push(c),
        }
    }
    s
}

/// The contents of `game.js`: the game as a JavaScript object literal. It is
/// written by serde_json, so any title (quotes, backslashes, emoji...) stays
/// valid JavaScript.
pub fn game_js(title: &str, slug: &str, rom: &[u8]) -> String {
    // A struct rather than a map, to keep the fields in this order: the
    // short ones first, readable at the start of the file.
    #[derive(serde::Serialize)]
    struct Game<'a> {
        title: &'a str,
        #[serde(rename = "saveKey")]
        save_key: String,
        rom: String,
    }
    let game = Game {
        title,
        save_key: format!("gbade:{slug}"),
        rom: base64::engine::general_purpose::STANDARD.encode(rom),
    };
    format!("window.GBADE_GAME = {};\n", serde_json::to_string(&game).expect("strings serialize"))
}

/// Zip the files of `dir` (not its subfolders) into `zip`, at the root of the
/// archive, `index.html` first. Returns the size of the ZIP.
pub fn zip_folder(dir: &Path, zip: &Path) -> Result<u64, WebExportError> {
    let err = |e: &dyn std::fmt::Display| WebExportError(format!("Cannot write {}: {e}", zip.display()));
    let rd = std::fs::read_dir(dir).map_err(|e| WebExportError(format!("Cannot read {}: {e}", dir.display())))?;
    let zip_abs = crate::paths::canonical(zip);
    let mut files: Vec<PathBuf> = rd
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_file() && crate::paths::canonical(p) != zip_abs)
        .collect();
    // Sorted for a reproducible archive; the page first, as some tools only
    // look at the first entries.
    files.sort_by_key(|p| (p.file_name().is_none_or(|n| n != PAGE), p.file_name().map(|n| n.to_os_string())));
    if let Some(parent) = zip.parent().filter(|p| !p.as_os_str().is_empty()) {
        std::fs::create_dir_all(parent).map_err(|e| err(&e))?;
    }
    let result = (|| -> Result<u64, WebExportError> {
        let file = std::fs::File::create(zip).map_err(|e| err(&e))?;
        let mut w = zip::ZipWriter::new(file);
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Deflated)
            .unix_permissions(0o644);
        for f in &files {
            let name = f.file_name().unwrap().to_string_lossy();
            let data = std::fs::read(f).map_err(|e| WebExportError(format!("Cannot read {}: {e}", f.display())))?;
            w.start_file(name.as_ref(), options).map_err(|e| err(&e))?;
            w.write_all(&data).map_err(|e| err(&e))?;
        }
        let file = w.finish().map_err(|e| err(&e))?;
        file.sync_all().ok();
        Ok(file.metadata().map(|m| m.len()).unwrap_or(0))
    })();
    if result.is_err() {
        // Never leave half an archive behind.
        let _ = std::fs::remove_file(zip);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read as _;

    /// A template with every file, `gbade-core.js` included or not.
    fn template(with_core: bool) -> tempfile::TempDir {
        let t = tempfile::tempdir().unwrap();
        std::fs::write(t.path().join("index.html"), "<title>{{TITLE}}</title><h1 data-name=\"{{TITLE}}\">{{TITLE}}</h1>")
            .unwrap();
        std::fs::write(t.path().join("player.js"), "// player").unwrap();
        std::fs::write(t.path().join("LICENSES.txt"), "licenses").unwrap();
        if with_core {
            std::fs::write(t.path().join("gbade-core.js"), "var GbadeCore;").unwrap();
        }
        t
    }

    fn parse_game_js(text: &str) -> serde_json::Value {
        let json = text.strip_prefix("window.GBADE_GAME = ").unwrap().strip_suffix(";\n").unwrap();
        serde_json::from_str(json).unwrap()
    }

    #[test]
    fn html_escaping() {
        assert_eq!(html_escape("Tom & Jerry's <Big> \"Day\""), "Tom &amp; Jerry&#39;s &lt;Big&gt; &quot;Day&quot;");
        assert_eq!(html_escape("Pokémon 🎮"), "Pokémon 🎮");
    }

    #[test]
    fn game_js_is_json_with_the_rom_in_base64() {
        let rom: Vec<u8> = (0..=255u8).cycle().take(1000).collect();
        let title = "He said \"hi\" \\ </script> 🎮\u{2028}";
        let v = parse_game_js(&game_js(title, "my-game", &rom));
        let obj = v.as_object().unwrap();
        assert_eq!(obj.keys().count(), 3);
        assert_eq!(v["title"], title);
        assert_eq!(v["saveKey"], "gbade:my-game");
        let decoded = base64::engine::general_purpose::STANDARD.decode(v["rom"].as_str().unwrap()).unwrap();
        assert_eq!(decoded, rom);
        assert!(game_js("x", "x", &[]).starts_with("window.GBADE_GAME = {\"title\":"), "title comes first");
    }

    #[test]
    fn the_folder_and_zip_hold_the_player_and_the_game() {
        let t = template(true);
        let tmp = tempfile::tempdir().unwrap();
        let out = tmp.path().join("build/web");
        std::fs::create_dir_all(&out).unwrap();
        std::fs::write(out.join("stale.txt"), "old").unwrap();
        write_folder(t.path(), "Tom & Jerry", "tom-jerry", b"ROM!", &out).unwrap();
        assert!(!out.join("stale.txt").exists(), "old files are removed");
        let page = std::fs::read_to_string(out.join("index.html")).unwrap();
        assert_eq!(page, "<title>Tom &amp; Jerry</title><h1 data-name=\"Tom &amp; Jerry\">Tom &amp; Jerry</h1>");
        assert_eq!(std::fs::read_to_string(out.join("player.js")).unwrap(), "// player");
        assert_eq!(std::fs::read_to_string(out.join("gbade-core.js")).unwrap(), "var GbadeCore;");
        assert_eq!(std::fs::read_to_string(out.join("LICENSES.txt")).unwrap(), "licenses");
        let game = parse_game_js(&std::fs::read_to_string(out.join("game.js")).unwrap());
        assert_eq!(game["title"], "Tom & Jerry");

        let zip_path = tmp.path().join("build/tom-jerry-web.zip");
        let size = zip_folder(&out, &zip_path).unwrap();
        assert_eq!(size, std::fs::metadata(&zip_path).unwrap().len());
        let mut z = zip::ZipArchive::new(std::fs::File::open(&zip_path).unwrap()).unwrap();
        let names: Vec<String> = (0..z.len()).map(|i| z.by_index(i).unwrap().name().unwrap().into_owned()).collect();
        assert_eq!(names.len(), 5, "{names:?}");
        assert_eq!(names[0], "index.html", "{names:?}");
        for f in ["index.html", "player.js", "gbade-core.js", "LICENSES.txt", "game.js"] {
            assert!(names.iter().any(|n| n == f), "{f} missing from {names:?}");
        }
        let mut entry = z.by_name("index.html").unwrap();
        assert_eq!(entry.compression(), zip::CompressionMethod::Deflated);
        let mut text = String::new();
        entry.read_to_string(&mut text).unwrap();
        assert_eq!(text, page);
    }

    #[test]
    fn a_missing_runtime_is_explained() {
        let t = template(false);
        let out = tempfile::tempdir().unwrap();
        let e = write_folder(t.path(), "Game", "game", b"", &out.path().join("web")).unwrap_err();
        assert!(e.0.contains("built without the web player: run `cargo xtask web-runtime`"), "{e}");
        assert!(!out.path().join("web").exists(), "nothing written");

        let t = template(true);
        std::fs::remove_file(t.path().join("player.js")).unwrap();
        let e = write_folder(t.path(), "Game", "game", b"", &out.path().join("web")).unwrap_err();
        assert!(e.0.contains("incomplete: player.js missing"), "{e}");
    }

    #[test]
    fn exporting_a_project_reads_its_rom() {
        let t = template(true);
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("gbade.toml"), "[game]\nname = \"Space \\\"Race\\\"\"\n").unwrap();
        let project = Project::open(tmp.path()).unwrap();
        let zip = project.build_dir().join(zip_name(&project));
        let e = export_project(&project, t.path(), &zip).unwrap_err();
        assert!(e.0.contains("Build the project first"), "{e}");

        std::fs::create_dir_all(project.build_dir()).unwrap();
        std::fs::write(project.rom_path(), b"rom").unwrap();
        let r = export_project(&project, t.path(), &zip).unwrap();
        assert_eq!(r.zip, project.build_dir().join("space-race-web.zip"));
        assert_eq!(r.index, project.build_dir().join("web/index.html"));
        assert!(r.zip_size > 0 && r.index.exists());
        let game = parse_game_js(&std::fs::read_to_string(r.dir.join("game.js")).unwrap());
        assert_eq!(game["title"], "Space \"Race\"");
        assert_eq!(game["saveKey"], "gbade:space-race");
    }

    #[test]
    fn a_zip_saved_inside_the_export_folder_does_not_contain_itself() {
        let t = template(true);
        let tmp = tempfile::tempdir().unwrap();
        let out = tmp.path().join("web");
        write_folder(t.path(), "Game", "game", b"ROM", &out).unwrap();
        let zip_path = out.join("game-web.zip");
        zip_folder(&out, &zip_path).unwrap();
        // Zipping again (e.g. a second export with the same choice) still
        // leaves the archive out of itself.
        zip_folder(&out, &zip_path).unwrap();
        let mut z = zip::ZipArchive::new(std::fs::File::open(&zip_path).unwrap()).unwrap();
        let names: Vec<String> = (0..z.len()).map(|i| z.by_index(i).unwrap().name().unwrap().into_owned()).collect();
        assert_eq!(names.len(), 5, "{names:?}");
        assert!(!names.iter().any(|n| n == "game-web.zip"), "{names:?}");
    }

    #[test]
    fn the_template_folder_is_never_overwritten() {
        let t = template(true);
        let e = write_folder(t.path(), "Game", "game", b"ROM", t.path()).unwrap_err();
        assert!(e.0.contains("template itself"), "{e}");
        assert!(t.path().join("player.js").exists(), "the template is untouched");
        assert!(!t.path().join("game.js").exists());
    }

    /// The page shipped in `web/` and this exporter agree: the title
    /// placeholder, the files it loads (in order: the emulator, the game,
    /// then the player), and nothing from the internet.
    #[test]
    fn the_shipped_page_loads_exactly_the_exported_files() {
        let web = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../web");
        let page = std::fs::read_to_string(web.join(PAGE)).unwrap();
        assert!(page.contains("<title>{{TITLE}}</title>"), "the title placeholder");
        let scripts: Vec<&str> = page.split("<script src=\"").skip(1).map(|s| s.split('"').next().unwrap()).collect();
        assert_eq!(scripts, ["gbade-core.js", GAME, "player.js"]);
        for s in ["player.js", "LICENSES.txt"] {
            assert!(web.join(s).is_file(), "{s} is not in web/");
        }
        for bad in ["src=\"http", "href=\"//", "src=\"//", "@import", "url(http", "<link rel=\"stylesheet\""] {
            assert!(!page.contains(bad), "the page must work offline and from file://: found {bad}");
        }
        let player = std::fs::read_to_string(web.join("player.js")).unwrap();
        assert!(!player.contains("fetch(") && !player.contains("XMLHttpRequest"), "no requests: file:// must work");
        assert!(player.contains("GBADE_GAME") && player.contains("saveKey"), "reads game.js as written by game_js");
        if web.join("gbade-core.js").is_file() {
            check_template(&web).unwrap();
        }
    }
}
