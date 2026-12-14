'use strict';

// These functions run in the isolated Electron preview page, without Node access.
function mountSamples([input, previous]) {
  const panel = document.createElement('section');
  panel.id = 'samples';
  panel.innerHTML = `
    <style>
      #samples { padding: 14px; font-size: 13px; }
      #samples .clips { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 14px; }
      #samples video, #samples .waiting { width: 100%; aspect-ratio: 16/9; border-radius: 6px; display: block; }
      #samples .waiting { display: grid; place-items: center; background: var(--bg-secondary); color: var(--text-secondary); }
      #samples figcaption { margin: 8px 0; font-weight: 600; }
      #samples p { margin: 6px 0 0; color: var(--text-secondary); }
    </style>
    <div class="clips">
      <figure><figcaption>原片 · 样片.mp4</figcaption></figure>
      <figure><figcaption>已有文件 · 样片 (1).mp4</figcaption></figure>
      <figure><figcaption>新成品</figcaption><div class="waiting">等待 MP4 转换完成</div></figure>
    </div>
    <p>默认静音循环播放。点「+ 添加视频」，保留 MP4，再点「转换所有」。成功后从左到右应看到蓝条、黄条、蓝条，三幅画面都会动。</p>`;
  const [source, existing, result] = panel.querySelectorAll('figure');
  function play(figure, url) {
    const video = document.createElement('video');
    video.muted = video.loop = video.autoplay = video.controls = true;
    video.controlsList.add('nodownload', 'noremoteplayback');
    video.addEventListener('error', () => {
      figure.querySelector('figcaption').textContent += ' · 无法播放';
    });
    video.src = url;
    figure.append(video);
    return video;
  }
  play(source, input);
  play(existing, previous);
  const list = document.querySelector('#conv-list');
  list.before(panel);
  // Follow the actual saved name. Only allow numbered MP4s in this run's sample directory.
  new MutationObserver(() => {
    const name = list.querySelector('.conv-meta')?.textContent.trim().match(/已保存为 (样片 \(\d+\)\.mp4)$/)?.[1];
    const current = result.querySelector('video');
    const url = name && new URL(encodeURIComponent(name), input).href;
    if (current?.src === url) return;
    current?.remove();
    result.querySelector('.waiting').style.display = name ? 'none' : '';
    result.querySelector('figcaption').textContent = name ? '新成品 · ' + name : '新成品';
    if (name) play(result, url).dataset.output = '';
  }).observe(list, { subtree: true, childList: true });
}

// Check decoded pixels from the same players the user sees, including the black subtitle strip.
function readFrames() {
  const canvas = document.createElement('canvas');
  canvas.width = 320;
  canvas.height = 180;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  return [...document.querySelectorAll('#samples video')].map(video => {
    ctx.drawImage(video, 0, 0, 320, 180);
    const [r, g, b] = ctx.getImageData(160, 10, 1, 1).data;
    const band = b > 200 && r < 60 ? 'blue' : r > 200 && g > 160 && b < 60 ? 'yellow' : 'unknown';
    const middle = ctx.getImageData(0, 24, 320, 116).data;
    let motion = 0;
    for (let i = 0; i < middle.length; i += 4) motion += middle[i] + middle[i + 1] + middle[i + 2];
    const strip = ctx.getImageData(0, 150, 320, 30).data;
    const subtitles = strip.some((value, i) => i % 4 !== 3 && value > 150);
    return { band, motion, subtitles };
  });
}

module.exports = { mountSamples, readFrames };
