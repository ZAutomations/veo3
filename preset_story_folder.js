'use strict';

const fs = require('fs');
const path = require('path');

module.exports = function presetStoryFolder(presetId, slugify, root) {
  const canonical = presetId === 'geography-map' ? 'map_animation' : slugify(presetId.replace(/^reference-/, ''));
  const legacy = slugify(presetId);
  if (root && canonical !== legacy &&
      !fs.existsSync(path.join(root, canonical)) &&
      fs.existsSync(path.join(root, legacy))) return legacy;
  return canonical;
};
