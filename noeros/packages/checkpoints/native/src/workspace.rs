use std::{
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    path::Path,
};

use anyhow::{Context, Result, ensure};
use gix::{Repository, object::tree::Editor, objs::tree::EntryKind};
use ignore::WalkBuilder;

const FILE_LIMIT: u64 = 16 * 1024 * 1024;
const TOTAL_LIMIT: u64 = 64 * 1024 * 1024;
const ENTRY_LIMIT: usize = 10_000;

pub fn capture(
    repo: &Repository,
    edit: &mut Editor<'_>,
    workspace: &Path,
    excluded: &[String],
) -> Result<()> {
    ensure!(
        workspace.is_absolute(),
        "snapshot workspace must be absolute"
    );
    let workspace = workspace.canonicalize()?;
    let excluded: Vec<_> = excluded.iter().map(|path| workspace.join(path)).collect();
    let mut total = 0;
    let mut walk = WalkBuilder::new(&workspace);
    walk.hidden(false)
        .follow_links(false)
        .git_global(false)
        .parents(false)
        .require_git(false);
    walk.filter_entry(move |entry| {
        if entry.depth() == 0 {
            return true;
        }
        let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
        !excluded.iter().any(|path| path == entry.path())
            && !matches!(name.as_str(), ".git" | ".z1" | ".noeros" | "node_modules" | ".env")
            && !name.starts_with(".env.")
            && !(entry.file_type().is_some_and(|kind| kind.is_dir())
                && (name == ".runtime"
                    || entry.path().join(".git").exists()
                    || entry.path().join(".z1-sessions").exists()))
    });
    for (index, entry) in walk.build().enumerate() {
        ensure!(
            index <= ENTRY_LIMIT,
            "workspace snapshot exceeds the entry limit"
        );
        let entry = entry?;
        if let Some(error) = entry.error() {
            anyhow::bail!("invalid workspace ignore rules: {error}");
        }
        if entry.depth() == 0 {
            continue;
        }
        let relative = entry.path().strip_prefix(&workspace)?;
        let relative = relative
            .to_str()
            .context("non-UTF-8 workspace path")?
            .replace(std::path::MAIN_SEPARATOR, "/");
        let kind = entry.file_type().context("unknown workspace entry type")?;
        if kind.is_dir() {
            continue;
        }
        ensure!(kind.is_file(), "unsupported workspace entry: {relative}");
        let path = entry.path().canonicalize()?;
        ensure!(
            path == entry.path(),
            "workspace entry moved during snapshot"
        );
        let file = File::open(path)?;
        let before = file.metadata()?;
        let limit = FILE_LIMIT.min(TOTAL_LIMIT - total);
        ensure!(
            before.len() <= limit,
            "workspace snapshot exceeds the byte limit at {relative}"
        );
        let mut bytes = Vec::new();
        (&file).take(limit + 1).read_to_end(&mut bytes)?;
        let after = file.metadata()?;
        ensure!(
            bytes.len() as u64 == before.len()
                && before.len() == after.len()
                && before.modified()? == after.modified()?,
            "workspace entry changed during capture: {relative}"
        );
        total += before.len();
        let id = repo.write_blob(bytes)?;
        let mode = if executable(&before) {
            EntryKind::BlobExecutable
        } else {
            EntryKind::Blob
        };
        edit.upsert(super::store::file_path(&relative)?.as_str(), mode, id)?;
    }
    Ok(())
}

pub fn materialize(tree: gix::Tree<'_>, directory: &Path) -> Result<()> {
    for entry in tree.iter() {
        let entry = entry?;
        let name = std::str::from_utf8(entry.filename())?;
        ensure!(!name.contains('/'), "invalid snapshot filename");
        super::store::file_path(name)?;
        let path = directory.join(name);
        match entry.mode().kind() {
            EntryKind::Tree => {
                fs::create_dir(&path)?;
                materialize(entry.object()?.try_into_tree()?, &path)?;
            }
            EntryKind::Blob | EntryKind::BlobExecutable => {
                let data = entry.object()?.try_into_blob()?;
                let mut output = OpenOptions::new().write(true).create_new(true).open(path)?;
                output.write_all(&data.data)?;
                #[cfg(unix)]
                if entry.mode().kind() == EntryKind::BlobExecutable {
                    use std::os::unix::fs::PermissionsExt;
                    output.set_permissions(fs::Permissions::from_mode(0o755))?;
                }
            }
            _ => anyhow::bail!("unsupported snapshot entry type"),
        }
    }
    Ok(())
}

fn executable(metadata: &fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        let _ = metadata;
        false
    }
}
