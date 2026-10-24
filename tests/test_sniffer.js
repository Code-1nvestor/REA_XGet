/**
 * 媒体嗅探判定逻辑单元测试
 */
const { isMediaResponse } = require('../src/main/browser');

let pass = 0;
let fail = 0;

function check(name, actual, expected) {
  const ok = expected === (actual !== null && actual !== false);
  if (ok) {
    pass++;
    console.log(`  ✅ ${name}`);
  } else {
    fail++;
    console.log(`  ❌ ${name} (期望 ${expected ? '命中' : '忽略'}, 实际 ${actual ? '命中' : '忽略'})`);
  }
}

function headers(ct) {
  return { 'Content-Type': [ct] };
}

console.log('=== 媒体嗅探判定测试 ===');

// 应命中
check('video/mp4', isMediaResponse({ url: 'https://a.com/v', responseHeaders: headers('video/mp4') }), true);
check('audio/mpeg', isMediaResponse({ url: 'https://a.com/a', responseHeaders: headers('audio/mpeg') }), true);
check('application/x-mpegURL', isMediaResponse({ url: 'https://a.com/live', responseHeaders: headers('application/x-mpegURL') }), true);
check('application/dash+xml', isMediaResponse({ url: 'https://a.com/stream', responseHeaders: headers('application/dash+xml') }), true);
check('.m3u8 无头', isMediaResponse({ url: 'https://a.com/index.m3u8', responseHeaders: {} }), true);
check('.mp4 无头', isMediaResponse({ url: 'https://a.com/v.mp4', responseHeaders: {} }), true);
check('octet-stream + .flv', isMediaResponse({ url: 'https://a.com/v.flv', responseHeaders: headers('application/octet-stream') }), true);

// 应忽略
check('图片 png', isMediaResponse({ url: 'https://a.com/x.png', responseHeaders: headers('image/png') }), false);
check('CSS', isMediaResponse({ url: 'https://a.com/style.css', responseHeaders: headers('text/css') }), false);
check('广告 video/mp4 路径含 /ads/', isMediaResponse({ url: 'https://a.com/ads/promo.mp4', responseHeaders: headers('video/mp4') }), false);
check('埋点 tracking', isMediaResponse({ url: 'https://t.com/track.gif', responseHeaders: headers('image/gif') }), false);
check('octet-stream 无扩展名', isMediaResponse({ url: 'https://a.com/download', responseHeaders: headers('application/octet-stream') }), false);
check('HTML 页面', isMediaResponse({ url: 'https://a.com/page', responseHeaders: headers('text/html') }), false);

console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
