use std::{
    io::Write,
    path::Path,
    process::{Command, Output, Stdio},
};

use serde_json::{Value, json};

fn invoke(store: &Path, request: Value) -> Output {
    let mut child = Command::new(env!("CARGO_BIN_EXE_noeros-checkpoint-store"))
        .arg(store)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(request.to_string().as_bytes())
        .unwrap();
    child.wait_with_output().unwrap()
}

fn call(store: &Path, request: Value) -> Value {
    let output = invoke(store, request);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}

fn append(expected: Value, context: &str, changes: Value) -> Value {
    json!({
        "operation": "append", "stream": "session-1", "expected": expected,
        "step": { "contextId": context, "tools": [{
            "name": "test", "arguments": { "action": context },
            "outcome": { "kind": "result", "value": { "ok": true } }
        }] },
        "changes": changes
    })
}

#[test]
fn persists_tool_history_and_file_states_across_processes() {
    let directory = tempfile::tempdir().unwrap();
    let store = directory.path().join("store.git");
    call(&store, json!({ "operation": "init" }));
    let initial = call(
        &store,
        append(
            Value::Null,
            "ctx-1",
            json!([
                { "kind": "write", "path": "site/index.html", "content": "AP8B" }
            ]),
        ),
    )["checkpoint"]
        .clone();
    for path in ["site", "site/index.html/child"] {
        assert!(
            !invoke(
                &store,
                append(
                    initial.clone(),
                    "invalid-replacement",
                    json!([
                        { "kind": "write", "path": path, "content": "AA==" }
                    ])
                )
            )
            .status
            .success()
        );
    }
    let read = call(&store, append(initial.clone(), "ctx-2", json!([])))["checkpoint"].clone();
    let mut rename = append(
        read.clone(),
        "ctx-3",
        json!([
            { "kind": "remove", "path": "site/index.html" },
            { "kind": "write", "path": "site/weather.html", "content": "AP8B" }
        ]),
    );
    rename["step"]["tools"][0]["outcome"] =
        json!({ "kind": "error", "value": "test failed after writing" });
    let later = call(&store, rename)["checkpoint"].clone();

    let file = |checkpoint: &Value, path| {
        call(
            &store,
            json!({
                "operation": "readFile", "checkpoint": checkpoint, "path": path
            }),
        )
    };
    assert_eq!(file(&initial, "site/index.html"), "AP8B");
    assert_eq!(file(&read, "site/index.html"), "AP8B");
    assert_eq!(file(&later, "site/index.html"), Value::Null);
    assert_eq!(file(&later, "site/weather.html"), "AP8B");
    let history = call(
        &store,
        json!({ "operation": "log", "stream": "session-1", "limit": 2 }),
    );
    assert_eq!(history.as_array().unwrap().len(), 2);
    assert_eq!(history[0]["checkpoint"], later);
    assert_eq!(history[0]["parent"], read);
    assert_eq!(history[0]["step"]["tools"][0]["outcome"]["kind"], "error");
    assert_eq!(history[1]["step"]["contextId"], "ctx-2");
    assert_eq!(history[1]["parent"], initial);
    let plan = invoke(
        &store,
        json!({ "operation": "planFork", "source": "session-1", "checkpoint": initial }),
    );
    assert!(!plan.status.success());
    assert!(String::from_utf8_lossy(&plan.stderr).contains("no complete workspace snapshot"));
    assert_eq!(
        call(
            &store,
            json!({ "operation": "log", "stream": "other", "limit": 5 })
        ),
        json!([])
    );
}

#[test]
fn rejects_stale_and_invalid_updates_without_advancing_history() {
    let directory = tempfile::tempdir().unwrap();
    let store = directory.path().join("store.git");
    call(&store, json!({ "operation": "init" }));
    let head = call(&store, append(Value::Null, "ctx-1", json!([])))["checkpoint"].clone();
    assert!(
        !invoke(&store, append(Value::Null, "stale", json!([])))
            .status
            .success()
    );
    assert!(
        !invoke(
            &store,
            append(
                head.clone(),
                "invalid",
                json!([
                    { "kind": "write", "path": "../outside", "content": "AA==" }
                ])
            )
        )
        .status
        .success()
    );
    let mut missing = append(head.clone(), "missing-parent", json!([]));
    missing.as_object_mut().unwrap().remove("expected");
    assert!(!invoke(&store, missing).status.success());
    let history = call(
        &store,
        json!({ "operation": "log", "stream": "session-1", "limit": 5 }),
    );
    assert_eq!(history.as_array().unwrap().len(), 1);
    assert_eq!(history[0]["checkpoint"], head);
    assert!(!directory.path().join("outside").exists());
    assert!(
        !invoke(directory.path(), json!({ "operation": "init" }))
            .status
            .success()
    );
}
