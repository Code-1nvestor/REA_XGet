const fs = require('node:fs');
const path = require('node:path');

// Publish a finished file without ever opening an existing destination for writing.
// A same-volume link is atomic on NTFS. On exFAT use an exclusive copy.
async function publishFile(source, destination) {
  const stat = fs.lstatSync(source);
  if (!stat.isFile() || !stat.size) throw new Error('未生成有效文件');
  const { dir, name, ext } = path.parse(destination);
  for (let i = 0; i < 10000; i++) {
    const target = path.join(dir, i ? `${name} (${i})${ext}` : name + ext);
    try {
      try {
        fs.linkSync(source, target);
      } catch (error) {
        if (!['ENOTSUP', 'ENOSYS', 'EXDEV', 'EPERM', 'EMLINK'].includes(error.code)) throw error;
        await fs.promises.copyFile(source, target, fs.constants.COPYFILE_EXCL);
      }
      return target;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  throw new Error('同名文件过多，无法创建成品');
}

module.exports = { publishFile };
