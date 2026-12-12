/* global chrome, helper, resumeDigest */

const renderResume = div => {
  const primary = div.querySelector('[data-id=download]');
  if (primary.dataset.action === 'start' || div.dataset.active === 'true') {
    return;
  }
  const saved = div.saved;
  const menu = div.querySelector('.download-menu');
  const alternate = menu.querySelector('[data-id=alternate]');
  alternate.dataset.action = saved ? 'normal' : 'resume';
  alternate.value = saved ? 'Download normally…' : 'Download with resume…';
  alternate.title = saved ? 'Save a separate copy without resuming' :
    div.resumeHLS ? 'Requires a completed HLS playlist' : 'Requires byte ranges and a strong ETag';
  for (const item of menu.querySelectorAll('[data-action=locate], [data-action=forget]')) {
    item.hidden = !saved;
  }
  if (saved) {
    // A legacy HLS checkpoint may still need its playlist fetched to learn the total.
    const completed = saved.index ?? saved.offset;
    primary.value = saved.total ? 'Resume ' + Math.floor(100 * completed / saved.total) + '%' : 'Resume';
    primary.title = 'Last saved progress for ' + saved.name + '. The file will be verified before resuming.';
  }
  else {
    primary.value = primary.defaultLabel;
    primary.title = primary.defaultTitle;
  }
};

const setupResume = async div => {
  if (!HTMLElement.prototype.showPopover || div.entry.blocked?.value || !self.showDirectoryPicker || !navigator.locks ||
    !/^https?:/.test(div.entry.url) || !(helper.hls(div) || helper.downloadable(div))) {
    return;
  }
  const primary = div.querySelector('[data-id=download]');
  primary.defaultLabel ??= primary.value;
  primary.defaultTitle ??= primary.title;
  const toggle = div.querySelector('[data-id=options]');
  const menu = div.querySelector('.download-menu');
  toggle.onclick = () => {
    if (menu.matches(':popover-open')) {
      menu.hidePopover();
      return;
    }
    menu.showPopover({source: toggle});
    const rect = toggle.getBoundingClientRect();
    menu.style.left = Math.max(0, rect.right - menu.offsetWidth) + 'px';
    menu.style.top = (rect.bottom + menu.offsetHeight <= innerHeight ?
      rect.bottom : Math.max(0, rect.top - menu.offsetHeight)) + 'px';
    menu.querySelector('input').focus();
  };
  menu.ontoggle = () => toggle.setAttribute('aria-expanded', menu.matches(':popover-open'));
  div.resumeHLS = helper.hls(div);
  const key = 'checkpoint:' + (div.resumeHLS ? 'hls:' : 'file:') + await resumeDigest(new Blob([div.entry.url]));
  div.resumeKey = key;
  div.saved = (await chrome.storage.local.get(key))[key];
  toggle.hidden = false;
  renderResume(div);
};

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !Object.keys(changes).some(key => key.startsWith('checkpoint:'))) {
    return;
  }
  for (const div of document.querySelectorAll('#hrefs .entry')) {
    if (div.resumeKey && changes[div.resumeKey]) {
      div.saved = changes[div.resumeKey].newValue;
      renderResume(div);
    }
  }
});
