(() => {
  'use strict';

  async function request(url, body, signal) {
    const init = { signal, cache: 'no-store' };
    if (body !== undefined) {
      init.method = 'POST';
      init.headers = { 'Content-Type': 'application/json' };
      init.body = JSON.stringify(body);
    }
    let response;
    try { response = await fetch(url, init); }
    catch (error) {
      if (error.name === 'AbortError') throw error;
      throw new Error('连不上本机学习服务，请重新打开。');
    }
    const result = await response.json().catch(() => null);
    if (!response.ok || !result) throw new Error(result?.error || '读取失败，请重试。');
    return result;
  }

  function home() {
    const form = document.getElementById('hku-picker');
    const course = document.getElementById('hku-course');
    const material = document.getElementById('hku-material');
    const open = document.getElementById('hku-open');
    const status = document.getElementById('hku-picker-status');
    const retry = document.getElementById('hku-retry');
    let loading;
    form.hidden = false;

    async function loadCourses() {
      status.textContent = '正在读取本机课程';
      retry.hidden = true;
      try {
        const { courses } = await request('/api/mastery/courses');
        course.replaceChildren(new Option('选择课程', ''), ...courses.map((item) => new Option(item.title, item.id)));
        course.disabled = !courses.length;
        status.textContent = courses.length ? '' : '本机还没有已同步的课程 PDF。';
        try { course.value = localStorage.getItem('hku-learning-course') || ''; } catch { /* Optional preference. */ }
        if (course.value) loadMaterials();
      } catch (error) {
        status.textContent = error.message;
        retry.hidden = false;
      }
    }

    async function loadMaterials() {
      loading?.abort();
      const controller = loading = new AbortController();
      material.replaceChildren(new Option('选择讲义 PDF', ''));
      retry.hidden = true;
      material.disabled = open.disabled = true;
      if (!course.value) { status.textContent = ''; return; }
      status.textContent = '正在读取讲义';
      try {
        const params = new URLSearchParams({ course: course.value });
        const { materials } = await request('/api/mastery/materials?' + params, undefined, controller.signal);
        if (loading !== controller) return;
        material.append(...materials.map((item) => new Option(item.title, item.id)));
        material.disabled = !materials.length;
        status.textContent = materials.length ? '' : '这门课程没有可用的 PDF。';
      } catch (error) {
        if (error.name === 'AbortError') return;
        status.textContent = error.message;
        retry.hidden = false;
      }
    }

    retry.addEventListener('click', () => course.value ? loadMaterials() : loadCourses());
    course.addEventListener('change', loadMaterials);
    material.addEventListener('change', () => { open.disabled = !material.value; });
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!course.value || !material.value) return;
      open.disabled = course.disabled = material.disabled = true;
      status.textContent = '正在打开对话';
      try {
        const data = await request('/api/mastery/session', { courseId: course.value, materialId: material.value });
        try { localStorage.setItem('hku-learning-course', course.value); } catch { /* Optional preference. */ }
        location.assign('/' + encodeURIComponent(data.slug) + '/');
      } catch (error) {
        status.textContent = error.message;
        open.disabled = course.disabled = material.disabled = false;
      }
    });
    loadCourses();
  }

  window.MasteryUI = { home, request };
})();
