const uploader = require('./facebook_uploader');

async function uploadReel({
  videoPath,
  caption = '',
  title = '',
  draft = false,
  schedule = null,
  storyboard = null
}) {
  return await uploader.uploadReel({
    videoPath,
    caption,
    title,
    draft,
    schedule,
    storyboard
  });
}

async function getStatus() {
  return await uploader.cmdStatus();
}

module.exports = {
  uploadReel,
  getStatus
};
