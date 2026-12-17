export const HEAD_DIRECTIONS = {
  FORWARD: 'FORWARD',
  LEFT: 'LEFT',
  RIGHT: 'RIGHT',
  TRANSITION: 'TRANSITION',
  UNKNOWN: 'UNKNOWN'
};

export const DEFAULT_HEAD_POSE_CONFIG = {
  // Normalized horizontal nose offset relative to inter-ocular distance
  yawThresholdRatio: 0.34,
  forwardResetRatio: 0.24,
  // Equivalent Euler angle thresholds (for ML Kit headEulerAngleY compatibility)
  yawThresholdDeg: 28,
  forwardResetDeg: 18
};

/**
 * Estimates horizontal head direction (LEFT / RIGHT / FORWARD) from:
 * - ML Kit-style `headEulerAngleY` (if provided), OR
 * - MediaPipe FaceDetector 6 normalized keypoints: [rightEye, leftEye, noseTip, ...]
 *
 * Vertical pitch (looking up/down), blinking, and facial expressions are ignored.
 */
export const estimateHorizontalHeadDirection = (
  faceDetection,
  config = DEFAULT_HEAD_POSE_CONFIG
) => {
  if (!faceDetection) {
    return { direction: HEAD_DIRECTIONS.UNKNOWN, yawRatio: 0 };
  }

  if (typeof faceDetection.headEulerAngleY === 'number') {
    const angle = faceDetection.headEulerAngleY;
    const absAngle = Math.abs(angle);
    if (absAngle >= config.yawThresholdDeg) {
      return {
        direction: angle < 0 ? HEAD_DIRECTIONS.LEFT : HEAD_DIRECTIONS.RIGHT,
        yawRatio: Number((angle / 60).toFixed(3))
      };
    }
    if (absAngle <= config.forwardResetDeg) {
      return { direction: HEAD_DIRECTIONS.FORWARD, yawRatio: Number((angle / 60).toFixed(3)) };
    }
    return { direction: HEAD_DIRECTIONS.TRANSITION, yawRatio: Number((angle / 60).toFixed(3)) };
  }

  const kp = faceDetection.keypoints;
  if (!Array.isArray(kp) || kp.length < 3) {
    return { direction: HEAD_DIRECTIONS.UNKNOWN, yawRatio: 0 };
  }

  const rightEye = kp[0];
  const leftEye = kp[1];
  const noseTip = kp[2];

  if (
    typeof rightEye?.x !== 'number' ||
    typeof leftEye?.x !== 'number' ||
    typeof noseTip?.x !== 'number'
  ) {
    return { direction: HEAD_DIRECTIONS.UNKNOWN, yawRatio: 0 };
  }

  const eyeDist = Math.abs(leftEye.x - rightEye.x);
  if (eyeDist < 0.015) {
    return { direction: HEAD_DIRECTIONS.UNKNOWN, yawRatio: 0 };
  }

  const eyeMidX = (rightEye.x + leftEye.x) / 2;
  const yawRatio = (noseTip.x - eyeMidX) / eyeDist;
  const absYaw = Math.abs(yawRatio);

  if (absYaw >= config.yawThresholdRatio) {
    return {
      direction: yawRatio < 0 ? HEAD_DIRECTIONS.LEFT : HEAD_DIRECTIONS.RIGHT,
      yawRatio: Number(yawRatio.toFixed(3))
    };
  }
  if (absYaw <= config.forwardResetRatio) {
    return {
      direction: HEAD_DIRECTIONS.FORWARD,
      yawRatio: Number(yawRatio.toFixed(3))
    };
  }
  return {
    direction: HEAD_DIRECTIONS.TRANSITION,
    yawRatio: Number(yawRatio.toFixed(3))
  };
};
