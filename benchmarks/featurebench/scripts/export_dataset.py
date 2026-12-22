#!/usr/bin/env python3
import argparse
import hashlib
import json
from pathlib import Path

from datasets import load_dataset
from huggingface_hub import HfApi


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--dataset", required=True)
    parser.add_argument("--revision", required=True)
    parser.add_argument("--split", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--metadata", required=True)
    args = parser.parse_args()

    resolved = HfApi().dataset_info(repo_id=args.dataset, revision=args.revision).sha
    if not resolved:
        raise RuntimeError("Hugging Face returned no immutable dataset revision")
    dataset = load_dataset(args.dataset, split=args.split, revision=resolved)
    output = Path(args.output)
    output.parent.mkdir(parents=True, exist_ok=True)
    rows = [json.dumps(dict(row), ensure_ascii=False, sort_keys=True) for row in dataset]
    payload = ("\n".join(rows) + "\n").encode("utf-8")
    output.write_bytes(payload)
    metadata = {
        "dataset": args.dataset,
        "requestedRevision": args.revision,
        "resolvedRevision": resolved,
        "split": args.split,
        "rows": len(rows),
        "sha256": hashlib.sha256(payload).hexdigest(),
    }
    Path(args.metadata).write_text(
        json.dumps(metadata, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )


if __name__ == "__main__":
    main()
