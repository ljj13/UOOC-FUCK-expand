'use strict';

// 使用 ImageMagick 从带 F 徽章的透明原图生成 Chrome 扩展图标。
const { execFileSync } = require('node:child_process');
const path = require('node:path');

for (const size of [16, 32, 48, 128]) {
  execFileSync('convert', [
    path.join(__dirname, 'source.png'), '-background', 'none',
    '-resize', size + 'x' + size, '-strip',
    'PNG32:' + path.join(__dirname, 'icon' + size + '.png')
  ]);
}
