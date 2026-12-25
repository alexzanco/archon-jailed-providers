"""The smallest real supervisor: `zai_core.sandbox.run_supervised` with a broker.

The released `zai-core-sandbox` command refuses every run, because a consumer must bring the
broker. This is that consumer for test/real-supervisor.test.ts, with one capability that
does nothing; the jail, the network rules, the capture root and the report are zai-core's.
"""

from __future__ import annotations

import argparse
import inspect
import json
import signal
import threading
from pathlib import Path

from zai_core.sandbox import BrokerContext, CapabilityBroker, SupervisorPolicy, run_supervised

# zai-core 0.11.0 added stdin_path; an older release must lack the option here too.
TAKES_STDIN = "stdin_path" in inspect.signature(run_supervised).parameters


def broker(policy: SupervisorPolicy, execution_policy):
    return CapabilityBroker(
        context=BrokerContext(
            run_id=policy.run_id,
            stage_instance_id=f"{policy.stage}:{policy.item_key}",
            external_id=policy.item_key,
            source_ids=frozenset(),
            output_path=execution_policy.output_path,
        ),
        policy=execution_policy,
        capabilities={"gate.run-deterministic": lambda: {"verdict": "green"}},
    )


def main() -> int:
    parser = argparse.ArgumentParser(prog="stub-supervisor")
    run = parser.add_subparsers(dest="command", required=True).add_parser("run")
    run.add_argument("--policy", required=True, type=Path)
    run.add_argument("--capture-root", required=True, type=Path)
    run.add_argument("--reuse-capture-root", action="store_true")
    run.add_argument("--seed-file", action="append", default=[])
    run.add_argument("--pass-env", action="append", default=[])
    if TAKES_STDIN:
        run.add_argument("--stdin-file", type=Path)
    run.add_argument("agent", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    abort = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: abort.set())
    extra = {"stdin_path": args.stdin_file} if TAKES_STDIN else {}
    result = run_supervised(
        SupervisorPolicy.from_file(args.policy),
        args.agent[1:],
        broker_factory=broker,
        abort_event=abort,
        capture_root=args.capture_root,
        reuse_capture_root=args.reuse_capture_root,
        seed_files=args.seed_file,
        pass_env=args.pass_env,
        **extra,
    )
    print(json.dumps(result.__dict__, separators=(",", ":")))
    return 0 if result.status == "ok" else 2


if __name__ == "__main__":
    raise SystemExit(main())
