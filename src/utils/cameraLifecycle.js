export const CAMERA_LIFECYCLE_STATES = {
  CAMERA_ACTIVE: 'CAMERA_ACTIVE',
  CAMERA_STOPPING: 'CAMERA_STOPPING',
  CAMERA_INACTIVE: 'CAMERA_INACTIVE',
  CAMERA_RESTARTING: 'CAMERA_RESTARTING',
  CAMERA_PERMISSION_REQUIRED: 'CAMERA_PERMISSION_REQUIRED',
  CAMERA_ERROR: 'CAMERA_ERROR'
};

/**
 * Stops every track on a MediaStream and detaches track.onended handlers.
 * Returns the number of tracks stopped.
 */
export const stopMediaStreamTracks = (stream) => {
  if (!stream || typeof stream.getTracks !== 'function') return 0;
  const tracks = stream.getTracks();
  for (const track of tracks) {
    try {
      track.onended = null;
      track.stop();
    } catch {
      // Ignore already-stopped track errors
    }
  }
  return tracks.length;
};

/**
 * Checks whether a MediaStream currently has at least one live video track.
 */
export const areStreamTracksLive = (stream) => {
  if (!stream || typeof stream.getVideoTracks !== 'function') return false;
  return stream.getVideoTracks().some((t) => t.readyState === 'live');
};

/**
 * Centralized camera lifecycle manager with serialized transitions, operation-sequence
 * cancellation, and single-stream / single-loop guarantees across rapid tab switches.
 */
export const createCameraLifecycleController = ({
  acquireStream,
  attachStream,
  detachStream,
  onStartLoops,
  onStopLoops,
  onStateChange
}) => {
  let state = CAMERA_LIFECYCLE_STATES.CAMERA_INACTIVE;
  let activeStream = null;
  let opSeq = 0;
  let disposed = false;
  let shouldBeActive = false;
  let inFlightStart = null;

  const setState = (nextState) => {
    if (state === nextState) return;
    state = nextState;
    onStateChange?.(nextState);
  };

  const stop = (reason = 'inactive') => {
    opSeq += 1;
    shouldBeActive = false;
    inFlightStart = null;

    if (
      state === CAMERA_LIFECYCLE_STATES.CAMERA_ACTIVE ||
      state === CAMERA_LIFECYCLE_STATES.CAMERA_RESTARTING
    ) {
      setState(CAMERA_LIFECYCLE_STATES.CAMERA_STOPPING);
    }

    try {
      onStopLoops?.(reason);
    } catch {
      // Ignore loop cleanup errors
    }

    if (activeStream) {
      stopMediaStreamTracks(activeStream);
      activeStream = null;
    }

    try {
      detachStream?.();
    } catch {
      // Ignore detach errors
    }

    setState(CAMERA_LIFECYCLE_STATES.CAMERA_INACTIVE);
  };

  const start = async (force = false) => {
    if (disposed) return null;

    if (!force && state === CAMERA_LIFECYCLE_STATES.CAMERA_ACTIVE && areStreamTracksLive(activeStream)) {
      return activeStream;
    }

    if (inFlightStart && !force) {
      return inFlightStart;
    }

    const mySeq = ++opSeq;
    shouldBeActive = true;

    // Clean up any leftover stream or loop before starting a fresh one
    try {
      onStopLoops?.('restart');
    } catch {
      // Ignore
    }
    if (activeStream) {
      stopMediaStreamTracks(activeStream);
      activeStream = null;
      detachStream?.();
    }

    setState(CAMERA_LIFECYCLE_STATES.CAMERA_RESTARTING);

    const runPromise = (async () => {
      try {
        const stream = await acquireStream();

        // If tab became hidden, pagehide fired, or component unmounted while awaiting permission/stream:
        if (disposed || !shouldBeActive || mySeq !== opSeq) {
          stopMediaStreamTracks(stream);
          return null;
        }

        // Extra guard: if another stream somehow exists, stop it first
        if (activeStream && activeStream !== stream) {
          stopMediaStreamTracks(activeStream);
        }

        activeStream = stream;
        await attachStream?.(stream);

        if (disposed || !shouldBeActive || mySeq !== opSeq) {
          stopMediaStreamTracks(stream);
          if (activeStream === stream) activeStream = null;
          detachStream?.();
          return null;
        }

        setState(CAMERA_LIFECYCLE_STATES.CAMERA_ACTIVE);
        onStartLoops?.();
        return stream;
      } catch (err) {
        if (disposed || !shouldBeActive || mySeq !== opSeq) {
          return null;
        }
        const isPermissionErr =
          err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError';
        setState(
          isPermissionErr
            ? CAMERA_LIFECYCLE_STATES.CAMERA_PERMISSION_REQUIRED
            : CAMERA_LIFECYCLE_STATES.CAMERA_ERROR
        );
        return null;
      } finally {
        if (inFlightStart === runPromise) {
          inFlightStart = null;
        }
      }
    })();

    inFlightStart = runPromise;
    return runPromise;
  };

  const handleTrackEnded = (endedStream) => {
    if (disposed || !shouldBeActive) return;
    if (activeStream && endedStream && activeStream !== endedStream) return;
    activeStream = null;
    try {
      onStopLoops?.('track_ended');
    } catch {
      // Ignore
    }
    detachStream?.();
    setState(CAMERA_LIFECYCLE_STATES.CAMERA_PERMISSION_REQUIRED);
  };

  const dispose = () => {
    disposed = true;
    stop('unmount');
  };

  return {
    getState: () => state,
    getActiveStream: () => activeStream,
    start,
    stop,
    handleTrackEnded,
    dispose
  };
};
