'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { preferRemotePhotoKey } = require('./reportMedia');

test('preferRemotePhotoKey fills empty mirror from remote', () => {
  assert.equal(
    preferRemotePhotoKey(null, 'remote-trips/WB1/departure_cam-1.jpg'),
    'remote-trips/WB1/departure_cam-1.jpg',
  );
});

test('preferRemotePhotoKey prefers remote-trips over sites mirror keys', () => {
  assert.equal(
    preferRemotePhotoKey(
      'sites/WB-03/mirror/WB1/departure_cam-1.jpg',
      'remote-trips/WB1/departure_cam-1.jpg',
    ),
    'remote-trips/WB1/departure_cam-1.jpg',
  );
});

test('preferRemotePhotoKey keeps mirror when remote has no admin key', () => {
  assert.equal(
    preferRemotePhotoKey('sites/WB-03/mirror/WB1/departure_cam-1.jpg', null),
    'sites/WB-03/mirror/WB1/departure_cam-1.jpg',
  );
});
