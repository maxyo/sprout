#!/usr/bin/env python3
import argparse
import json
from pathlib import Path

import docker

from featurebench.infer.container import ContainerManager
from featurebench.infer.models import TaskInstance
from featurebench.infer.runtime import RuntimeHandler


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--container", required=True)
    parser.add_argument("--instance", required=True)
    parser.add_argument("--log", required=True)
    args = parser.parse_args()

    data = json.loads(Path(args.instance).read_text(encoding="utf-8"))
    instance = TaskInstance.from_dict(data)
    container = docker.from_env().containers.get(args.container)
    manager = ContainerManager()
    handler = RuntimeHandler(manager)
    ok = handler.initialize_runtime(container, instance, Path(args.log), white_box=False)
    if not ok:
        raise RuntimeError(f"FeatureBench initialization failed for {instance.instance_id}")


if __name__ == "__main__":
    main()
