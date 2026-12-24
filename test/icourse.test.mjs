import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createICourse, ICOURSE_ORIGIN, parseCoursePage, parseSearchPage } from '../src/icourse.mjs';

// Markup below mirrors the anonymous pages served on 2026-12-05.
function searchPage({ query = '数据结构', total = 2, page = 1, rows = [], nextPage = null, title = null } = {}) {
  const next = nextPage
    ? `<li><a href="/search/?q=${encodeURIComponent(query)}&amp;page=${nextPage}&amp;term=" aria-label="Next"><span>&raquo;</span></a></li>`
    : '<li class="disabled"><a href="#" aria-label="Next"><span>&raquo;</span></a></li>';
  return `<!doctype html><html><head>
<title>${title ?? `搜索课程「${query}」`} - USTC评课社区</title></head><body>
<div class="container"><div class="row float-element">
  <div class="top-pd-md bm-pd-sm"><span class="blue h4 desktop">搜索课程「${query}」</span></div>
  <div class="ud-pd-sm"><span class="text-muted">共 ${total} 门课（当前第 ${page} 页）</span></div>
  ${rows.join('\n')}
  <nav><ul class="pagination"><li class="active"><a href="#">${page}</a></li>${next}</ul></nav>
</div></div></body></html>`;
}

function row({ courseId, name, teachers = null, terms = '2024秋', code = '011127', rating = '9.3', count = 15, truncated = false }) {
  const display = teachers
    ? `（${teachers.join(', ')}${truncated ? '...' : ''}）`
    : '';
  return `<div class="ud-pd-md dashed"><div class="row"><div class="col-md-12 col-xs-12">
  <a class="px16" href="/course/${courseId}/">${name}${display}</a>
  <span class="yexi-course-materials-badge" data-course-code="${code}"></span>
  <span class="small text-muted">${terms}</span>
  <div class="ud-pd-sm blue">
    <span class="rl-pd-sm h4">${rating}</span><span class="text-muted px12">(${count} 人评价)</span>
  </div>
  <ul class="text-muted list-inline list-unstyled">
    <li class="right-mg-md">课程难度：中等</li>
    <li class="right-mg-md">作业多少：很多</li>
    <li class="right-mg-md">给分好坏：超好</li>
    <li class="right-mg-md">收获大小：很多</li>
  </ul>
</div></div></div>`;
}

function review({ id, author, stars = 5, term = '2021秋', body, attachments = 0, loginOnly = false, replies = [] }) {
  const starsHtml = Array.from({ length: 5 }, (_, index) =>
    `<span class="glyphicon glyphicon-${index < stars ? 'star' : 'star-empty'}"></span>`
  ).join('');
  const attachmentHtml = Array.from({ length: attachments }, (_, index) =>
    `<p><a href="#" data-toggle="modal" data-target="#signin">IMG_${index}.jpg</a></p>`
  ).join('');
  const content = loginOnly
    ? ''
    : `<div class="review-content ck-content" id="review-content-${id}"><p><div><p>${body}</p>${attachmentHtml}</div></p></div>`;
  const repliesHtml = replies.map((reply, index) => `<div class="review-comment ud-pd-sm solid" id="review-comment-${reply.id ?? 9000 + index}">
    <a href="/user/4496"><bdi class="comment-author">${reply.author}</bdi></a>：<span>${reply.body}</span>
    <span class="small text-muted float-right"><span class="localtime" style="display: none;">${reply.localtime ?? '07/20/2023 08:15:57'}</span></span>
  </div>`).join('');
  return `<div class="ud-pd-md dashed review" id="review-${id}">
  <div class="blue ud-pd-sm">
    <span class="right-pd-sm px16"><a href=/user/1><bdi>${author}</bdi></a></span>
    ${starsHtml}
    <span class="left-pd-md">${term}</span>
  </div>
  <ul class="text-muted list-inline list-unstyled top-pd-sm desktop">
    <li class="right-mg-md">课程难度：简单</li>
    <li class="right-mg-md">作业多少：很少</li>
    <li class="right-mg-md">给分好坏：杀手</li>
    <li class="right-mg-md">收获大小：没有</li>
  </ul>
  ${content}
  <div class="bm-pd-md grey" id="review-${id}">
    <span class="small localtime" style="display: none;">07/25/2023 08:08:15</span>
    <a class="nounderline" href="#"><span id="review-upvote-count-${id}">13</span></a>
    <a class="nounderline" href="javascript: show_review_comments(${id})"><span id="review-comment-count-${id}">1</span></a>
    <span class="review-links" data-clipboard-text="https://icourse.club/course/1/#review-${id}">复制链接</span>
  </div>
  <div id="review-${id}-comments" class="review-comments panel panel-default" style="display:none">
    <div class="panel-body">${repliesHtml}<div class="ud-pd-sm">立即<a href="#" data-toggle="modal" data-target="#signin">登录</a>，说说你的看法</div></div>
  </div>
</div>`;
}

function coursePage({
  courseId = 20657,
  name = '数据结构',
  headerTeachers = '马建辉, 龚伟',
  meta = '2021秋 &nbsp;课程号：01112701',
  rating = '9.5',
  ratingCount = 10,
  sideTeachers = [['1226', '马建辉'], ['16711', '龚伟']],
  reviews = [],
  reviewCount = reviews.length,
  description = '数据结构是计算机学科一门重要的专业基础课。',
  aiSummary = '教学水平 讲解清楚。'
} = {}) {
  const side = sideTeachers
    .map(([id, teacher]) => `<div class="ud-pd-md dashed"><h3 class="blue"><a href="/teacher/${id}/"><bdi>${teacher}</bdi></a></h3><p>教师主页：暂无</p></div>`)
    .join('');
  return `<!doctype html><html><head><title>${name} - USTC评课社区</title></head><body>
<div class="container"><div class="row float-element">
  <div class="col-md-8 inline-h3">
    <span class="blue h3">${name}</span><span class="h3 blue mobile">（${headerTeachers}）</span>
    <span class="small grey align-bottom left-pd-sm desktop">${meta}</span>
    <div class="desktop ud-pd-sm blue">
      <span class="rl-pd-sm h4">${rating}</span><span class="rl-pd-sm text-muted">(${ratingCount}人评价)</span>
    </div>
    <ul class="text-muted list-inline list-unstyled ud-pd-sm">
      <li class="right-mg-md">课程难度：中等</li>
      <li class="right-mg-md">作业多少：中等</li>
      <li class="right-mg-md">给分好坏：超好</li>
      <li class="right-mg-md">收获大小：一般</li>
    </ul>
    <table class="table table-condensed no-border">
      <tr><td><strong>选课类别：</strong>计划内与自由选修</td><td><strong>教学类型：</strong>理论实验课</td></tr>
      <tr><td><strong>开课单位：</strong>计算机科学与技术系</td><td><strong><span style="user-select:none">　　</span>学分：</strong>4.0</td></tr>
    </table>
    <div class="showmore-text ck-content review-content" id="course-intro"><p>${description}</p></div>
    <div class="showmore-text ck-content review-content" id="course-summary"><div><h3>教学水平</h3><p>${aiSummary}</p></div></div>
    <div class="solid ud-pd-md inline-h3"><span class="blue h3" id="review-anchor">点评</span></div>
    <span class="rl-pd-sm text-muted">${reviewCount}条点评</span>
    ${reviews.join('\n')}
  </div>
  <div class="col-md-4 rl-pd-lg">${side}</div>
</div></div></body></html>`;
}

function respond(map) {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    const entry = map(url);
    if (!entry) return { ok: false, status: 404, headers: { get: () => 'text/html' }, text: async () => '' };
    if (entry.error) throw entry.error;
    return {
      ok: entry.status === undefined || entry.status < 400,
      status: entry.status ?? 200,
      headers: { get: (name) => (String(name).toLowerCase() === 'content-type' ? 'text/html; charset=utf-8' : null) },
      text: async () => entry.body
    };
  };
  return { calls, fetchImpl };
}

test('parseCoursePage reads co-teaching, code, rating and public review excerpt', () => {
  const html = coursePage({
    reviews: [
      review({ id: 70091, author: '元素女皇', stars: 4, body: '收拾宿舍 才想起原来的考卷还在我手里', attachments: 2 }),
      review({ id: 70092, author: '甲', body: '讲解清楚' })
    ]
  });
  const parsed = parseCoursePage(html, { courseId: 20657, reviewLimit: 5, excerptChars: 200 });
  assert.equal(parsed.ok, true);
  const course = parsed.course;
  assert.equal(course.name, '数据结构');
  assert.equal(course.courseCode, '01112701');
  assert.deepEqual(course.terms, ['2021秋']);
  assert.deepEqual(course.teachers.map((teacher) => teacher.name), ['马建辉', '龚伟']);
  assert.equal(course.teachers[0].teacherId, 1226);
  assert.equal(course.rating, 9.5);
  assert.equal(course.ratingCount, 10);
  assert.equal(course.dimensions.grading, '超好');
  assert.equal(course.metadata['学分'], '4.0');
  assert.equal(course.displayedReviewCount, 2);
  assert.equal(course.reviews.length, 2);
  const [first, second] = course.reviews;
  assert.equal(first.permalink, `${ICOURSE_ORIGIN}/course/20657/#review-70091`);
  assert.equal(first.excerpt, '收拾宿舍 才想起原来的考卷还在我手里');
  assert.equal(first.attachmentCount, 2);
  assert.equal(first.attachmentsRequireSignIn, true);
  assert.equal(first.visibility, 'public');
  assert.equal(first.stars, 4);
  assert.equal(first.publishedAt, '2023-07-25');
  assert.equal(second.attachmentCount, 0);
  assert.equal(JSON.stringify(course).includes('IMG_0.jpg'), false);
  assert.equal(course.description.includes('重要的专业基础课'), true);
  assert.equal(course.aiSummaryNote.length > 0, true);
});

test('parseCoursePage extracts public replies and paginates reviews', async () => {
  const html = coursePage({
    reviews: [
      review({ id: 70091, author: '甲', body: '点评一', replies: [
        { id: 14110, author: 'Flurry', body: '回复正文内容', localtime: '07/20/2023 08:15:57' }
      ] }),
      review({ id: 70092, author: '乙', body: '点评二' }),
      review({ id: 70093, author: '丙', body: '点评三' })
    ]
  });
  const first = parseCoursePage(html, { courseId: 20657, reviewLimit: 2, excerptChars: 200 });
  assert.equal(first.ok, true);
  assert.equal(first.course.reviewPage, 1);
  assert.equal(first.course.reviewPageCount, 2);
  assert.equal(first.course.reviewTotalShown, 3);
  assert.equal(first.course.reviewsReturned, 2);
  assert.equal(first.course.reviewsTruncated, true);
  assert.equal(first.course.hasMoreReviews, true);
  assert.equal(first.course.nextReviewPage, 2);
  const [firstReview] = first.course.reviews;
  assert.equal(firstReview.replyCount, 1);
  assert.deepEqual(firstReview.replies, [{
    replyId: 14110,
    author: 'Flurry',
    excerpt: '回复正文内容',
    publishedAt: '2023-07-20'
  }]);
  assert.equal(firstReview.repliesTruncated, false);
  const second = parseCoursePage(html, { courseId: 20657, reviewLimit: 2, excerptChars: 200, reviewPage: 2 });
  assert.deepEqual(second.course.reviews.map((item) => item.reviewId), [70093]);
  assert.equal(second.course.reviewPage, 2);
  assert.equal(second.course.hasMoreReviews, false);
  assert.equal(second.course.nextReviewPage, null);
  const client = createICourse({
    fetch: async () => ({
      ok: true,
      status: 200,
      headers: { get: () => 'text/html; charset=utf-8' },
      text: async () => html
    })
  });
  const pageTwo = await client.course({ courseId: 20657, page: 2, reviewLimit: 2, excerptChars: 200 });
  assert.equal(pageTwo.state, 'ok');
  assert.equal(pageTwo.course.reviewPage, 2);
  assert.deepEqual(pageTwo.course.reviews.map((item) => item.reviewId), [70093]);
});

test('parseCoursePage marks a review without public content as login_required', () => {
  const parsed = parseCoursePage(
    coursePage({ reviews: [review({ id: 5, author: '乙', body: '', loginOnly: true })] }),
    { courseId: 20657, reviewLimit: 3, excerptChars: 120 }
  );
  assert.equal(parsed.ok, true);
  const [only] = parsed.course.reviews;
  assert.equal(only.visibility, 'login_required');
  assert.equal(only.excerpt, null);
  assert.equal(only.permalink, `${ICOURSE_ORIGIN}/course/20657/#review-5`);
});

test('parseCoursePage refuses pages that are not a course detail', () => {
  assert.equal(parseCoursePage('<html><title>登录 - USTC评课社区</title></html>', { courseId: 1 }).ok, false);
  assert.equal(parseCoursePage('', { courseId: 1 }).ok, false);
});

test('parseSearchPage reports totals, paging and same-name rows', () => {
  const html = searchPage({
    total: 69,
    nextPage: 2,
    rows: [
      row({ courseId: 14079, name: '数据结构', teachers: ['万寿红'], terms: '2024秋...' }),
      row({ courseId: 20657, name: '数据结构', teachers: ['马建辉', '龚伟'], code: '011127', truncated: true })
    ]
  });
  const parsed = parseSearchPage(html, { query: '数据结构' });
  assert.equal(parsed.ok, true);
  assert.equal(parsed.kind, 'courses');
  assert.equal(parsed.total, 69);
  assert.equal(parsed.page, 1);
  assert.equal(parsed.nextPage, 2);
  assert.equal(parsed.nextUrl, `${ICOURSE_ORIGIN}/search/?q=%E6%95%B0%E6%8D%AE%E7%BB%93%E6%9E%84&page=2&term=`);
  assert.equal(parsed.rows.length, 2);
  const [first, second] = parsed.rows;
  assert.equal(first.sameName, true);
  assert.equal(second.sameName, true);
  assert.deepEqual(first.teachers, ['万寿红']);
  assert.deepEqual(second.teachers, ['马建辉', '龚伟']);
  assert.equal(second.teachersTruncated, true);
  assert.equal(first.rating, 9.3);
  assert.equal(first.termsTruncated, true);
});

test('parseSearchPage distinguishes the site review fallback from an empty course search', () => {
  const fallback = parseSearchPage(
    '<html><head><title>搜索点评「数据结构」 - USTC评课社区</title></head><body></body></html>'
  );
  assert.equal(fallback.kind, 'reviews');
  const empty = parseSearchPage(
    '<html><head><title>您的搜索「zzzzqqqq」没有匹配到任何点评 - USTC评课社区</title></head><body></body></html>'
  );
  assert.equal(empty.kind, 'empty');
  assert.equal(empty.rows.length, 0);
});

test('search disambiguates same-name courses by teacher and keeps the source link', async () => {
  const listHtml = searchPage({
    total: 3,
    rows: [
      row({ courseId: 2916, name: '数据结构', teachers: ['马建辉'] }),
      row({ courseId: 20657, name: '数据结构', teachers: ['马建辉', '龚伟'] }),
      row({ courseId: 14079, name: '数据结构', teachers: ['万寿红'] })
    ]
  });
  const { calls, fetchImpl } = respond((url) => {
    if (url.startsWith(`${ICOURSE_ORIGIN}/search/`)) return { body: listHtml };
    return null;
  });
  const client = createICourse({ fetch: fetchImpl });
  const result = await client.search({ query: '数据结构', teachers: ['龚伟'] });
  assert.equal(result.state, 'ok');
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].courseId, 20657);
  assert.deepEqual(result.candidates[0].teachers, ['马建辉', '龚伟']);
  assert.equal(result.candidates[0].sameName, true);
  assert.equal(result.source.url, `${ICOURSE_ORIGIN}/search/?q=%E6%95%B0%E6%8D%AE%E7%BB%93%E6%9E%84+%E9%BE%9A%E4%BC%9F`);
  assert.equal(result.webHandoff.url, result.source.url);
  assert.equal(calls.length, 1);
});

test('search verifies a truncated teacher list on the course page', async () => {
  const listHtml = searchPage({
    total: 1,
    rows: [row({ courseId: 26585, name: '物理创新能力提升实验II', teachers: ['张增明', '祝巍', '王中平'], code: 'PHYS270201', truncated: true })]
  });
  const detailHtml = coursePage({
    courseId: 26585,
    name: '物理创新能力提升实验II',
    headerTeachers: '张增明,  祝巍,  王中平...',
    meta: '2026秋 2025秋 &nbsp;课程号：PHYS270201',
    sideTeachers: [['160', '张增明'], ['339', '祝巍'], ['14611', '陈宇翱']]
  });
  const { calls, fetchImpl } = respond((url) => {
    if (url.startsWith(`${ICOURSE_ORIGIN}/search/`)) return { body: listHtml };
    if (url === `${ICOURSE_ORIGIN}/course/26585/`) return { body: detailHtml };
    return null;
  });
  const client = createICourse({ fetch: fetchImpl });
  const result = await client.search({ query: '物理创新能力提升实验II', teachers: ['陈宇翱'] });
  assert.equal(result.state, 'ok');
  assert.equal(result.candidates.length, 1);
  assert.deepEqual(result.candidates[0].teachers, ['张增明', '祝巍', '陈宇翱']);
  assert.equal(result.candidates[0].teachersTruncated, false);
  assert.equal(calls.length, 2);
});

test('search resolves an exact course code through the course page', async () => {
  const listHtml = searchPage({
    total: 2,
    rows: [
      row({ courseId: 2916, name: '数据结构', teachers: ['马建辉'], code: '011127' }),
      row({ courseId: 20657, name: '数据结构', teachers: ['马建辉', '龚伟'], code: '011127' })
    ]
  });
  const { calls, fetchImpl } = respond((url) => {
    if (url.startsWith(`${ICOURSE_ORIGIN}/search/`)) return { body: listHtml };
    if (url === `${ICOURSE_ORIGIN}/course/2916/`) {
      return { body: coursePage({ courseId: 2916, headerTeachers: '马建辉', meta: '2021秋 &nbsp;课程号：01112702', sideTeachers: [['1226', '马建辉']] }) };
    }
    if (url === `${ICOURSE_ORIGIN}/course/20657/`) return { body: coursePage({ courseId: 20657 }) };
    return null;
  });
  const client = createICourse({ fetch: fetchImpl });
  const result = await client.search({ query: '01112701' });
  assert.equal(result.state, 'ok');
  assert.equal(result.matchedBy, 'courseCodeExact');
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].courseId, 20657);
  assert.equal(result.candidates[0].courseCodeVerified, true);
  assert.equal(result.candidates[0].courseCode, '01112701');
  assert.equal(result.truncated, false);
  assert.equal(calls.filter((url) => url.startsWith(`${ICOURSE_ORIGIN}/course/`)).length, 2);
});

test('search returns empty, no-match and review-fallback states without inventing courses', async () => {
  const empty = respond(() => ({
    body: '<html><head><title>您的搜索「zzzz」没有匹配到任何点评 - USTC评课社区</title></head><body></body></html>'
  }));
  const emptyClient = createICourse({ fetch: empty.fetchImpl });
  const emptyResult = await emptyClient.search({ query: 'zzzz' });
  assert.equal(emptyResult.state, 'empty');
  assert.equal(emptyResult.total, 0);
  assert.deepEqual(emptyResult.candidates, []);

  const fallback = respond(() => ({
    body: '<html><head><title>搜索点评「数据结构」 - USTC评课社区</title></head><body></body></html>'
  }));
  const fallbackResult = await createICourse({ fetch: fallback.fetchImpl }).search({ query: '数据结构' });
  assert.equal(fallbackResult.state, 'no_course_results');
  assert.deepEqual(fallbackResult.candidates, []);

  const noMatch = respond(() => ({
    body: searchPage({ total: 1, rows: [row({ courseId: 2916, name: '数据结构', teachers: ['马建辉'] })] })
  }));
  const noMatchResult = await createICourse({ fetch: noMatch.fetchImpl }).search({ query: '数据结构', teachers: ['万寿红'] });
  assert.equal(noMatchResult.state, 'no_match');
  assert.deepEqual(noMatchResult.candidates, []);
});

test('search reports unavailable when the page cannot be read', async () => {
  const client = createICourse({
    fetch: async () => {
      throw Object.assign(new Error('fetch failed'), { code: 'NETWORK' });
    }
  });
  const result = await client.search({ query: '数据结构' });
  assert.equal(result.state, 'unavailable');
  assert.equal(result.candidates.length, 0);
  assert.ok(result.message.length > 0);
});

test('course returns bounded public excerpts plus a web handoff for restricted content', async () => {
  const html = coursePage({
    reviews: [
      review({ id: 70091, author: '元素女皇', stars: 4, body: '考卷还在我手里', attachments: 3 }),
      review({ id: 70093, author: '丁', body: '', attachments: 1 }),
      review({ id: 70092, author: '丙', body: '', loginOnly: true })
    ]
  });
  const { fetchImpl } = respond((url) => (url === `${ICOURSE_ORIGIN}/course/20657/` ? { body: html } : null));
  const client = createICourse({ fetch: fetchImpl });
  const result = await client.course({ courseId: 20657, reviewLimit: 3, excerptChars: 80 });
  assert.equal(result.state, 'ok');
  assert.equal(result.source.url, `${ICOURSE_ORIGIN}/course/20657/`);
  assert.equal(result.webHandoff.url, `${ICOURSE_ORIGIN}/course/20657/`);
  assert.equal(result.access.mode, 'anonymous_public');
  assert.equal(result.access.attachmentCount, 4);
  assert.equal(result.access.restrictedReviews, 1);
  assert.equal(result.access.allReturnedReviewsPublic, false);
  assert.equal(result.course.reviews[0].visibility, 'public');
  assert.equal(result.course.reviews[1].visibility, 'public');
  assert.equal(result.course.reviews[1].excerpt, null);
  assert.equal(result.course.reviews[1].attachmentCount, 1);
  assert.equal(result.course.reviews[2].visibility, 'login_required');
  assert.equal(result.course.reviews[2].excerpt, null);
  assert.equal(result.course.reviewsTruncated, false);
});

test('course reports not_found, restricted and unavailable without leaking upstream text', async () => {
  const notFound = createICourse({
    fetch: async () => ({
      ok: false,
      status: 404,
      headers: { get: () => 'text/html' },
      text: async () => 'SECRET upstream body'
    })
  });
  const missing = await notFound.course({ courseId: 999 });
  assert.equal(missing.state, 'not_found');
  assert.equal(JSON.stringify(missing).includes('SECRET'), false);

  const forbidden = createICourse({
    fetch: async () => ({ ok: false, status: 403, headers: { get: () => 'text/html' }, text: async () => 'SECRET' })
  });
  const denied = await forbidden.course({ courseId: 999 });
  assert.equal(denied.state, 'restricted');
  assert.equal(denied.webHandoff.url, `${ICOURSE_ORIGIN}/course/999/`);

  const invalid = await createICourse({ fetch: async () => { throw new Error('must not fetch'); } }).course({ courseId: 0 });
  assert.equal(invalid.state, 'invalid');

  const malformed = createICourse({
    fetch: async () => ({ ok: true, status: 200, headers: { get: () => 'text/html' }, text: async () => '<html><title>其他站点</title></html>' })
  });
  const unavailable = await malformed.course({ courseId: 20657 });
  assert.equal(unavailable.state, 'unavailable');
});

test('search and course reject empty or oversized input before any request', async () => {
  let fetched = 0;
  const client = createICourse({ fetch: async () => { fetched += 1; throw new Error('no'); } });
  assert.equal((await client.search({ query: '   ' })).state, 'invalid');
  assert.equal((await client.course({ courseId: -1 })).state, 'invalid');
  assert.equal(fetched, 0);
});

test('requests are limited to icourse.club and never carry credentials', async () => {
  const seen = [];
  const client = createICourse({
    fetch: async (url, init) => {
      seen.push({ url: String(url), init });
      return {
        ok: true,
        status: 200,
        headers: { get: (name) => (String(name).toLowerCase() === 'content-type' ? 'text/html' : null) },
        text: async () => searchPage({ total: 0 })
      };
    }
  });
  await client.search({ query: '数据结构' });
  assert.equal(seen.length, 1);
  assert.equal(new URL(seen[0].url).hostname, 'icourse.club');
  assert.equal(seen[0].init.headers.cookie, undefined);
  assert.equal(seen[0].init.headers.authorization, undefined);
  assert.equal(seen[0].init.redirect, 'manual');
});
