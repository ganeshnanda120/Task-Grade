# Task Grade — Custom Phone Detector Training & Validation Pipeline

## 1. Why MediaPipe Model Maker (EfficientDet-Lite0 / MobileNetMultiAvg) Instead of Arbitrary YOLOX TFLite
`@mediapipe/tasks-vision` `ObjectDetector.createFromOptions()` requires:
- A single `IMAGE` input tensor (`uint8` `[1, H, W, 3]` or normalized `float32` with `NormalizationOptions`).
- 4 post-processed NMS output tensors (`location [1, N, 4]`, `category [1, N]`, `score [1, N]`, `num_detections [1]`).
- Embedded `TFLITE_MODEL_METADATA` + `labelmap.txt`.

An arbitrary PyTorch/ONNX -> TFLite export of YOLOX-Nano outputs raw `[1, 8400, 5 + C]` feature maps without Task Library metadata and will fail to load in MediaPipe `ObjectDetector`. MediaPipe Model Maker (`Apache-2.0`) natively exports Task-Library-compliant `.tflite` models.

## 2. Dataset Requirements (Strict Train / Val / Test Separation)
Collect and annotate (Pascal VOC XML) images covering:
1. Front screen, plain rear surface, rear camera module, thin side profile.
2. Portrait, landscape, tilted, rotated, 1-hand, 2-hand, partially covered, edge-cropped.
3. Distances: 1m, 2m, 3m, 4m, 5m, 6m (at 640×480 and 1280×720).
4. Negative hard examples (unannotated or distinct negative classes): calculators, remotes, books, wallets, reflections, phone photos, computer screens.

## 3. Local Training & Export (WSL2 Ubuntu / Linux, Python 3.10)
`mediapipe-model-maker` depends on `tensorflow-text`, which does **not** have native Windows wheels. On Windows 10/11, run inside **WSL2 (Ubuntu)** or Google Colab:

```bash
# Inside WSL2 (Ubuntu) with Python 3.10:
python3.10 -m venv .venv
source .venv/bin/activate
pip install --upgrade pip
pip install -r training/phone_detector/requirements.txt
python training/phone_detector/train_phone_detector.py --dataset_dir /mnt/c/path/to/dataset --output_dir public/models
```

## 4. Browser Integration
Place the exported `custom_phone_detector.tflite` in `public/models/custom_phone_detector.tflite` and set in `.env.local`:
```env
VITE_CUSTOM_PHONE_MODEL_URL=/models/custom_phone_detector.tflite
```
`proctoringWorker.js` loads it alongside `efficientdet_lite0_int8`, tags detections with `detectorSource: 'custom_phone'`, isolates errors, and passes detections through `objectTracker.js` + `warningManager.js`.
