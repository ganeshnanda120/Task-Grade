import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CAMERA_LIFECYCLE_STATES,
  areStreamTracksLive,
  createCameraLifecycleController,
  stopMediaStreamTracks
} from '../src/utils/cameraLifecycle.js';

const createMockStream = (id) => {
  const track = {
    id: `track_${id}`,
    readyState: 'live',
    onended: null,
    stop() {
      this.readyState = 'ended';
    }
  };
  return {
    id: `stream_${id}`,
    getTracks: () => [track],
    getVideoTracks: () => [track],
    track
  };
};

test('camera turns ON on start, stops all tracks on tab hide, and restarts cleanly on return', async () => {
  let streamSeq = 0;
  const createdStreams = [];
  let attachedStream = null;
  let loopStarts = 0;
  let loopStops = 0;
  const states = [];

  const controller = createCameraLifecycleController({
    acquireStream: async () => {
      const s = createMockStream(++streamSeq);
      createdStreams.push(s);
      return s;
    },
    attachStream: async (s) => {
      attachedStream = s;
    },
    detachStream: () => {
      attachedStream = null;
    },
    onStartLoops: () => {
      loopStarts += 1;
    },
    onStopLoops: () => {
      loopStops += 1;
    },
    onStateChange: (st) => states.push(st)
  });

  // 1. Exam starts -> Camera ON
  await controller.start();
  assert.equal(controller.getState(), CAMERA_LIFECYCLE_STATES.CAMERA_ACTIVE);
  assert.equal(areStreamTracksLive(createdStreams[0]), true);
  assert.equal(attachedStream, createdStreams[0]);
  assert.equal(loopStarts, 1);

  // 2. Tab switch / minimize -> Camera OFF & tracks stopped
  controller.stop('visibility_hidden');
  assert.equal(controller.getState(), CAMERA_LIFECYCLE_STATES.CAMERA_INACTIVE);
  assert.equal(createdStreams[0].track.readyState, 'ended');
  assert.equal(areStreamTracksLive(createdStreams[0]), false);
  assert.equal(attachedStream, null);
  assert.equal(loopStops >= 1, true);

  // 3. Return to exam -> New stream acquired, old remains stopped, loops resume
  await controller.start();
  assert.equal(controller.getState(), CAMERA_LIFECYCLE_STATES.CAMERA_ACTIVE);
  assert.equal(createdStreams.length, 2);
  assert.equal(createdStreams[0].track.readyState, 'ended');
  assert.equal(createdStreams[1].track.readyState, 'live');
  assert.equal(attachedStream, createdStreams[1]);
  assert.equal(loopStarts, 2);

  // 4. Exam submitted / blocked / unmounted -> dispose keeps camera OFF
  controller.dispose();
  assert.equal(controller.getState(), CAMERA_LIFECYCLE_STATES.CAMERA_INACTIVE);
  assert.equal(createdStreams[1].track.readyState, 'ended');
  const afterDispose = await controller.start();
  assert.equal(afterDispose, null);
  assert.equal(createdStreams.length, 2);
});

test('rapid tab switching cancels in-flight getUserMedia and prevents duplicate streams or loops', async () => {
  let streamSeq = 0;
  const createdStreams = [];
  const resolvers = [];
  let loopStarts = 0;

  const controller = createCameraLifecycleController({
    acquireStream: () =>
      new Promise((resolve) => {
        const s = createMockStream(++streamSeq);
        createdStreams.push(s);
        resolvers.push(() => resolve(s));
      }),
    attachStream: async () => {},
    detachStream: () => {},
    onStartLoops: () => {
      loopStarts += 1;
    },
    onStopLoops: () => {}
  });

  // Rapidly start -> stop (tab hidden mid-request) -> start again
  const p1 = controller.start();
  controller.stop('visibility_hidden');
  const p2 = controller.start();

  // Resolve both streams out of order or in order
  resolvers[0]();
  resolvers[1]();
  await Promise.all([p1, p2]);

  // First (stale) stream MUST be stopped immediately; only second stream is live
  assert.equal(createdStreams[0].track.readyState, 'ended');
  assert.equal(createdStreams[1].track.readyState, 'live');
  assert.equal(controller.getState(), CAMERA_LIFECYCLE_STATES.CAMERA_ACTIVE);
  assert.equal(loopStarts, 1);

  controller.dispose();
  assert.equal(createdStreams[1].track.readyState, 'ended');
});

test('permission revocation transitions to CAMERA_PERMISSION_REQUIRED and stops tracks safely', async () => {
  const err = new Error('Permission denied');
  err.name = 'NotAllowedError';

  const controller = createCameraLifecycleController({
    acquireStream: async () => {
      throw err;
    },
    attachStream: async () => {},
    detachStream: () => {},
    onStartLoops: () => {},
    onStopLoops: () => {}
  });

  const res = await controller.start();
  assert.equal(res, null);
  assert.equal(controller.getState(), CAMERA_LIFECYCLE_STATES.CAMERA_PERMISSION_REQUIRED);

  assert.equal(stopMediaStreamTracks(null), 0);
});
