"""
Reproducible local training, evaluation, and MediaPipe-compatible TFLite export
for Task Grade's dedicated smart-device / rear-facing phone detector.

License: Apache-2.0 (MediaPipe Model Maker + TensorFlow + EfficientDet-Lite0).
Privacy: 100% local training; no cloud uploads or paid APIs.

Expected dataset directory layout (Pascal VOC XML or COCO JSON):
  dataset/
    train/   (images + Annotations/*.xml or labels.json)
    val/     (images + Annotations/*.xml or labels.json)
    test/    (images + Annotations/*.xml or labels.json)

Recommended classes in annotations:
  - phone_front, phone_back, phone_side (mapped or kept separate;
    proctoringWorker + objectTracker normalize custom_phone labels -> 'cell phone')
  - Include negative hard examples (remote, calculator, book, wallet, monitor)
    as background (unannotated or separate negative classes) to prevent false positives.
"""

import argparse
import json
from pathlib import Path
from mediapipe_model_maker import object_detector


def validate_split_dirs(dataset_dir: Path):
    for split in ("train", "val", "test"):
        split_dir = dataset_dir / split
        if not split_dir.exists():
            raise FileNotFoundError(
                f"Missing required '{split}' directory at {split_dir}. "
                "Keep train, val, and test strictly separated."
            )
    # Verify no overlapping filenames between train and test
    train_files = {p.name for p in (dataset_dir / "train").rglob("*") if p.is_file()}
    test_files = {p.name for p in (dataset_dir / "test").rglob("*") if p.is_file()}
    overlap = train_files & test_files
    if overlap:
        raise ValueError(
            f"Data leakage detected: {len(overlap)} shared filenames between train and test."
        )


def verify_tflite_metadata(tflite_path: Path):
    """Verify exported TFLite contains Task Library metadata, labelmap, & 4 NMS tensors."""
    import tensorflow as tf

    interpreter = tf.lite.Interpreter(model_path=str(tflite_path))
    interpreter.allocate_tensors()
    input_details = interpreter.get_input_details()
    output_details = interpreter.get_output_details()

    if len(input_details) != 1:
        raise RuntimeError(f"Expected 1 input tensor, got {len(input_details)}")
    if len(output_details) < 4:
        raise RuntimeError(
            f"Expected >= 4 NMS output tensors for MediaPipe ObjectDetector, got {len(output_details)}"
        )

    associated_files = []
    metadata_json = None
    try:
        from tflite_support import metadata as _metadata

        displayer = _metadata.MetadataDisplayer.with_model_file(str(tflite_path))
        associated_files = list(displayer.get_packed_associated_file_list())
        metadata_json = displayer.get_metadata_json()
    except Exception as exc:
        raise RuntimeError(
            f"Missing or unreadable TFLITE_MODEL_METADATA in {tflite_path}: {exc}"
        ) from exc

    if not associated_files:
        raise RuntimeError(
            "Exported TFLite has no packed labelmap associated file; MediaPipe ObjectDetector requires it."
        )

    return {
        "input_shape": [int(x) for x in input_details[0]["shape"]],
        "input_dtype": str(input_details[0]["dtype"]),
        "output_count": len(output_details),
        "output_shapes": [[int(x) for x in o["shape"]] for o in output_details],
        "associated_files": associated_files,
        "has_metadata_json": bool(metadata_json),
    }


def main():
    parser = argparse.ArgumentParser(description="Train custom MediaPipe phone detector")
    parser.add_argument("--dataset_dir", type=Path, required=True, help="Path to dataset root")
    parser.add_argument("--output_dir", type=Path, default=Path("artifacts"), help="Export directory")
    parser.add_argument("--epochs", type=int, default=40)
    parser.add_argument("--batch_size", type=int, default=8)
    parser.add_argument("--learning_rate", type=float, default=0.03)
    parser.add_argument(
        "--arch",
        choices=["efficientdet_lite0", "mobilenet_multi_avg"],
        default="efficientdet_lite0",
    )
    args = parser.parse_args()

    validate_split_dirs(args.dataset_dir)
    args.output_dir.mkdir(parents=True, exist_ok=True)

    train_data = object_detector.Dataset.from_pascal_voc_folder(str(args.dataset_dir / "train"))
    val_data = object_detector.Dataset.from_pascal_voc_folder(str(args.dataset_dir / "val"))
    test_data = object_detector.Dataset.from_pascal_voc_folder(str(args.dataset_dir / "test"))

    spec = (
        object_detector.SupportedModels.EFFICIENTDET_LITE0
        if args.arch == "efficientdet_lite0"
        else object_detector.SupportedModels.MOBILENET_MULTI_AVG
    )

    hparams = object_detector.HParams(
        epochs=args.epochs,
        batch_size=args.batch_size,
        learning_rate=args.learning_rate,
        export_dir=str(args.output_dir),
    )
    options = object_detector.ObjectDetectorOptions(supported_model=spec, hparams=hparams)

    model = object_detector.ObjectDetector.create(
        train_data=train_data,
        validation_data=val_data,
        options=options,
    )

    eval_result = model.evaluate(test_data, batch_size=4)
    if isinstance(eval_result, dict):
        parsed_metrics = {k: float(v) for k, v in eval_result.items()}
    elif isinstance(eval_result, (list, tuple)):
        parsed_metrics = {}
        for idx, item in enumerate(eval_result):
            if isinstance(item, dict):
                for k, v in item.items():
                    parsed_metrics[k] = float(v)
            else:
                parsed_metrics[f"metric_{idx}"] = float(item)
    else:
        parsed_metrics = {"loss": float(eval_result)}

    tflite_name = "custom_phone_detector.tflite"
    model.export_model(model_name=tflite_name)

    tflite_path = args.output_dir / tflite_name
    compat = verify_tflite_metadata(tflite_path)

    report = {
        "architecture": args.arch,
        "test_metrics": parsed_metrics,
        "tflite_path": str(tflite_path),
        "compatibility": compat,
    }
    (args.output_dir / "training_report.json").write_text(json.dumps(report, indent=2))
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
