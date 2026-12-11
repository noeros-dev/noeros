use std::{
    fs,
    path::{Path, PathBuf},
};

use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use gix::{ObjectId, objs::tree::EntryKind, refs::transaction::PreviousValue};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const MARKER: &str = "z1-checkpoint-store";
const VERSION: &str = "1\n";
const STEP_PATH: &str = "step.json";

pub struct Store(gix::Repository);

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Step {
    pub context_id: String,
    pub tools: Vec<ToolEvent>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub title: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub file_gaps: Vec<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub workspace_snapshot: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ToolEvent {
    pub name: String,
    pub arguments: Value,
    pub outcome: ToolOutcome,
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "kind", content = "value", rename_all = "camelCase")]
pub enum ToolOutcome {
    Result(Value),
    Error(String),
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum Change {
    Write {
        path: String,
        content: String,
        #[serde(default)]
        executable: bool,
    },
    Remove {
        path: String,
    },
}

#[derive(Serialize)]
pub struct Record {
    checkpoint: String,
    parent: Option<String>,
    step: Step,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ForkPlan {
    pub source_head: String,
    pub head_context_id: String,
    pub context_id: String,
    pub later_steps: usize,
    pub recent_outcomes: Vec<String>,
}

impl Store {
    pub fn init(path: &Path) -> Result<()> {
        fs::create_dir(path).context("checkpoint store requires a new directory")?;
        gix::init_bare(path)?;
        fs::write(path.join(MARKER), VERSION)?;
        Ok(())
    }

    pub fn open(path: &Path) -> Result<Self> {
        ensure!(
            fs::read_to_string(path.join(MARKER)).context("missing checkpoint store marker")?
                == VERSION,
            "unsupported checkpoint store version"
        );
        let repo = gix::open_opts(path, gix::open::Options::isolated())?;
        ensure!(repo.is_bare(), "checkpoint store must be a bare repository");
        Ok(Self(repo))
    }

    pub fn append(
        &self,
        stream: &str,
        expected: Option<&str>,
        mut step: Step,
        changes: &[Change],
        workspace: Option<&Path>,
        excluded: &[String],
    ) -> Result<ObjectId> {
        let reference = stream_ref(stream)?;
        let parent = expected
            .map(|id| ObjectId::from_hex(id.as_bytes()))
            .transpose()?;
        ensure!(
            self.head(&reference)? == parent,
            "checkpoint stream head changed"
        );
        ensure!(!step.context_id.is_empty(), "missing context id");
        let tree = match parent.filter(|_| workspace.is_none()) {
            Some(id) => self.0.find_commit(id)?.tree_id()?.detach(),
            None => self.0.object_hash().empty_tree(),
        };
        let mut edit = self.0.edit_tree(tree)?;
        step.workspace_snapshot = workspace.is_some();
        if let Some(workspace) = workspace {
            ensure!(
                changes.is_empty(),
                "workspace snapshots cannot include deltas"
            );
            super::workspace::capture(&self.0, &mut edit, workspace, excluded)?;
        }
        for change in changes {
            match change {
                Change::Write {
                    path,
                    content,
                    executable,
                } => {
                    let path = file_path(path)?;
                    // Load the path and refuse to replace a tree at its leaf.
                    edit.remove_leaf(path.as_str())?;
                    // Upsert would also silently turn a file along the path into a tree.
                    for (end, _) in path.match_indices('/') {
                        let parent = &path[..end];
                        ensure!(
                            edit.get(parent).is_none_or(|entry| entry.mode().is_tree()),
                            "checkpoint parent path refers to a file"
                        );
                    }
                    let data = STANDARD.decode(content).context("invalid file content")?;
                    let id = self.0.write_blob(data)?;
                    let mode = if *executable {
                        EntryKind::BlobExecutable
                    } else {
                        EntryKind::Blob
                    };
                    edit.upsert(path.as_str(), mode, id)?;
                }
                Change::Remove { path } => {
                    edit.remove_leaf(file_path(path)?.as_str())?;
                }
            }
        }
        let metadata = self.0.write_blob(serde_json::to_vec(&step)?)?;
        edit.upsert(STEP_PATH, EntryKind::Blob, metadata)?;
        let signature = gix::actor::Signature {
            name: "Z1".into(),
            email: "checkpoints@z1.local".into(),
            time: gix::date::Time::now_utc(),
        };
        let mut time_buf = Default::default();
        let signature = signature.to_ref(&mut time_buf);
        let commit =
            self.0
                .new_commit_as(signature, signature, "Z1 checkpoint", edit.write()?, parent)?;
        let constraint = parent.map_or(PreviousValue::MustNotExist, |id| {
            PreviousValue::MustExistAndMatch(gix::refs::Target::Object(id))
        });
        self.0
            .reference(reference.as_str(), commit.id, constraint, "Z1 checkpoint")?;
        Ok(commit.id)
    }

    pub fn log(&self, stream: &str, limit: u32, summary: bool) -> Result<Value> {
        let mut next = self.stream_head(stream)?;
        let mut records = Vec::new();
        for _ in 0..limit {
            let Some(id) = next else { break };
            let commit = self.0.find_commit(id)?;
            let step = read_step(&commit)?;
            next = commit.parent_ids().next().map(|parent| parent.detach());
            if summary {
                records.push(json!({
                    "checkpoint": id.to_string(),
                    "complete": step.workspace_snapshot,
                    "title": step.title,
                    "tools": step.tools.into_iter().map(|tool| tool.name).collect::<Vec<_>>(),
                    "fileGaps": step.file_gaps,
                }));
            } else {
                records.push(json!(Record {
                    checkpoint: id.to_string(),
                    parent: next.map(|parent| parent.to_string()),
                    step,
                }));
            }
        }
        Ok(Value::Array(records))
    }

    pub fn stream_head(&self, stream: &str) -> Result<Option<ObjectId>> {
        self.head(&stream_ref(stream)?)
    }

    pub fn plan_fork(&self, source: &str, checkpoint: &str) -> Result<ForkPlan> {
        let target = ObjectId::from_hex(checkpoint.as_bytes())?;
        let head = self
            .stream_head(source)?
            .context("checkpoint stream is empty")?;
        let mut next = Some(head);
        let head_context_id = read_step(&self.0.find_commit(head)?)?.context_id;
        let mut later_steps = 0;
        let mut recent_outcomes = Vec::new();
        while let Some(id) = next {
            let commit = self.0.find_commit(id)?;
            if id == target {
                let step = read_step(&commit)?;
                ensure!(
                    step.workspace_snapshot,
                    "checkpoint has no complete workspace snapshot"
                );
                return Ok(ForkPlan {
                    source_head: head.to_string(),
                    head_context_id,
                    context_id: step.context_id,
                    later_steps,
                    recent_outcomes,
                });
            }
            later_steps += 1;
            if later_steps <= 12 {
                let step = read_step(&commit)?;
                if !step.title.is_empty() {
                    recent_outcomes.push(step.title);
                }
                for tool in step.tools.iter().rev().take(8) {
                    let raw = match &tool.outcome {
                        ToolOutcome::Error(error) => format!("error: {error}"),
                        ToolOutcome::Result(Value::String(result)) => result.clone(),
                        ToolOutcome::Result(value) => value.to_string(),
                    };
                    let detail: String = raw
                        .lines()
                        .next()
                        .unwrap_or_default()
                        .chars()
                        .take(240)
                        .collect();
                    let name: String = tool.name.chars().take(96).collect();
                    recent_outcomes.push(format!("{name}: {detail}"));
                }
            }
            next = commit.parent_ids().next().map(|id| id.detach());
        }
        anyhow::bail!("checkpoint is not in the source stream")
    }

    pub fn fork(
        &self,
        source: &str,
        checkpoint: &str,
        expected: &str,
        stream: &str,
        parent: &Path,
        metadata: &Value,
    ) -> Result<PathBuf> {
        let plan = self.plan_fork(source, checkpoint)?;
        ensure!(plan.source_head == expected, "source stream head changed");
        let expected = ObjectId::from_hex(expected.as_bytes())?;
        let reference = stream_ref(stream)?;
        ensure!(
            self.head(&reference)?.is_none(),
            "destination stream already exists"
        );
        ensure!(
            parent.is_absolute() && fs::symlink_metadata(parent)?.is_dir(),
            "branch parent must be an absolute, real directory"
        );
        let checkpoint = ObjectId::from_hex(checkpoint.as_bytes())?;
        let commit = self.0.find_commit(checkpoint)?;
        let directory = tempfile::Builder::new()
            .prefix("branch-")
            .tempdir_in(parent)?;
        if let Some(entry) = commit.tree()?.lookup_entry(["files"])? {
            super::workspace::materialize(entry.object()?.try_into_tree()?, directory.path())?;
        }
        let state = directory.path().join(".noeros");
        fs::create_dir(&state)?;
        fs::write(state.join("branch.json"), serde_json::to_vec(metadata)?)?;
        ensure!(
            self.stream_head(source)? == Some(expected),
            "source stream head changed during checkout"
        );
        self.0.reference(
            reference.as_str(),
            checkpoint,
            PreviousValue::MustNotExist,
            "Z1 checkpoint fork",
        )?;
        Ok(directory.keep())
    }

    pub fn read_file(&self, checkpoint: &str, path: &str) -> Result<Option<Vec<u8>>> {
        let path = file_path(path)?;
        let commit = self
            .0
            .find_commit(ObjectId::from_hex(checkpoint.as_bytes())?)?;
        let Some(entry) = commit.tree()?.lookup_entry(path.split('/'))? else {
            return Ok(None);
        };
        Ok(Some(entry.object()?.try_into_blob()?.take_data()))
    }

    fn head(&self, reference: &str) -> Result<Option<ObjectId>> {
        let Some(reference) = self.0.try_find_reference(reference)? else {
            return Ok(None);
        };
        Ok(Some(
            reference
                .try_id()
                .context("symbolic checkpoint reference")?
                .detach(),
        ))
    }
}

fn stream_ref(stream: &str) -> Result<String> {
    ensure!(
        !stream.is_empty()
            && stream.len() <= 128
            && stream
                .bytes()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-' || c == b'_'),
        "invalid checkpoint stream"
    );
    Ok(format!("refs/z1/{stream}"))
}

fn read_step(commit: &gix::Commit<'_>) -> Result<Step> {
    let entry = commit
        .tree()?
        .lookup_entry([STEP_PATH])?
        .context("missing step metadata")?;
    Ok(serde_json::from_slice(
        &entry.object()?.try_into_blob()?.data,
    )?)
}

pub(crate) fn file_path(path: &str) -> Result<String> {
    ensure!(
        path.split('/').all(|part| {
            !part.is_empty()
                && part != "."
                && part != ".."
                && !part.eq_ignore_ascii_case(".git")
                && !part.eq_ignore_ascii_case(".noeros")
                && !part.eq_ignore_ascii_case(".z1")
                && !part.ends_with(['.', ' '])
                && !part.contains(['\\', ':', '<', '>', '"', '|', '?', '*'])
                && !part.chars().any(char::is_control)
                && gix::validate::path::component(part.into(), None, Default::default()).is_ok()
        }),
        "invalid checkpoint file path"
    );
    Ok(format!("files/{path}"))
}
