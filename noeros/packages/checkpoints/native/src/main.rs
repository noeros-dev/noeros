use std::{io, path::PathBuf, process::ExitCode};

use anyhow::{Context, Result};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Deserialize;
use serde_json::{Value, json};

mod store;
mod workspace;
use store::{Change, Step, Store};

#[derive(Deserialize)]
#[serde(tag = "operation", rename_all = "camelCase", deny_unknown_fields)]
enum Request {
    Init,
    Append {
        stream: String,
        // Required even for the first step. An explicit null means an empty stream.
        expected: Value,
        step: Step,
        changes: Vec<Change>,
        workspace: Option<PathBuf>,
        #[serde(default)]
        excluded: Vec<String>,
    },
    Log {
        stream: String,
        limit: u32,
        #[serde(default)]
        summary: bool,
    },
    Head {
        stream: String,
    },
    ReadFile {
        checkpoint: String,
        path: String,
    },
    PlanFork {
        source: String,
        checkpoint: String,
    },
    Fork {
        source: String,
        checkpoint: String,
        expected: String,
        stream: String,
        parent: PathBuf,
        metadata: Value,
    },
}

fn execute() -> Result<Value> {
    let mut args = std::env::args_os().skip(1);
    let path = PathBuf::from(args.next().context("expected the checkpoint store path")?);
    anyhow::ensure!(
        args.next().is_none(),
        "expected only the checkpoint store path"
    );
    anyhow::ensure!(path.is_absolute(), "checkpoint store path must be absolute");

    let request = serde_json::from_reader(io::stdin().lock()).context("invalid request")?;
    if matches!(request, Request::Init) {
        Store::init(&path)?;
        return Ok(json!({}));
    }
    let store = Store::open(&path)?;
    match request {
        Request::Init => unreachable!(),
        Request::Append {
            stream,
            expected,
            step,
            changes,
            workspace,
            excluded,
        } => {
            let expected = serde_json::from_value::<Option<String>>(expected)?;
            let id = store.append(
                &stream,
                expected.as_deref(),
                step,
                &changes,
                workspace.as_deref(),
                &excluded,
            )?;
            Ok(json!({ "checkpoint": id.to_string() }))
        }
        Request::Log {
            stream,
            limit,
            summary,
        } => Ok(store.log(&stream, limit, summary)?),
        Request::Head { stream } => Ok(json!(store.stream_head(&stream)?.map(|id| id.to_string()))),
        Request::ReadFile { checkpoint, path } => {
            let content = store.read_file(&checkpoint, &path)?;
            Ok(json!(content.map(|bytes| STANDARD.encode(bytes))))
        }
        Request::PlanFork { source, checkpoint } => {
            Ok(json!(store.plan_fork(&source, &checkpoint)?))
        }
        Request::Fork {
            source,
            checkpoint,
            expected,
            stream,
            parent,
            metadata,
        } => {
            let path = store.fork(&source, &checkpoint, &expected, &stream, &parent, &metadata)?;
            Ok(json!({ "workspace": path }))
        }
    }
}

fn main() -> ExitCode {
    match execute().and_then(|value| {
        serde_json::to_writer(io::stdout().lock(), &value)?;
        Ok(())
    }) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error:#}");
            ExitCode::FAILURE
        }
    }
}
