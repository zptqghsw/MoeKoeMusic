import fs from 'node:fs';
import path from 'node:path';
import express from 'express';

// 每日自动签到（服务端，多用户）：
// 凭据与开关按 userid 分别保存在容器数据目录。
// 调度规则：每天在配置的时间窗口内（默认 9:00-10:00，北京时间）随机一个时刻首次签到；
// 失败后每小时重试一次，最多重试 3 次；全部失败则当天不再自动签到。
// 签到接口与前端手动签到一致：/youth/day/vip（领取1天畅听VIP）+ /youth/day/vip/upgrade（升级概念版）。

const API_BASE = process.env.AUTO_SIGNIN_API || 'http://127.0.0.1:6521';
const DATA_DIR = process.env.AUTO_SIGNIN_DATA_DIR || path.join(process.cwd(), 'data');
const STATE_FILE = path.join(DATA_DIR, 'auto-signin.json');
const TZ_OFFSET_MINUTES = Number(process.env.TZ_OFFSET_MINUTES ?? 480); // 默认 UTC+8
const WINDOW_START_HOUR = Number(process.env.AUTO_SIGNIN_WINDOW_START ?? 9);
const WINDOW_END_HOUR = Number(process.env.AUTO_SIGNIN_WINDOW_END ?? 10);
const RETRY_INTERVAL_MS = 60 * 60 * 1000; // 失败后每小时重试一次
const MAX_RETRIES = 3; // 首次失败后最多重试次数
const CHECK_INTERVAL_MS = 60 * 1000; // 每分钟检查一次是否到达计划时刻
const USER_INTERVAL_MS = 3000; // 多账号依次签到时的间隔，降低风控概率

function localNow(date = new Date()) {
	return new Date(date.getTime() + TZ_OFFSET_MINUTES * 60 * 1000);
}

function localDateKey(date = new Date()) {
	return localNow(date).toISOString().slice(0, 10);
}

// 当天计划首签时刻：窗口内随机（每个账号每天各自随机）
function randomScheduledAt(dateKey) {
	const windowMs = Math.max(0, (WINDOW_END_HOUR - WINDOW_START_HOUR) * 3600 * 1000);
	const offset = Math.floor(Math.random() * (windowMs + 1));
	return new Date(new Date(`${dateKey}T00:00:00Z`).getTime() + WINDOW_START_HOUR * 3600 * 1000 + offset - TZ_OFFSET_MINUTES * 60 * 1000).toISOString();
}

// 状态结构：{ users: { [userid]: { userInfo, device, enabled, attemptDate, scheduledAt,
//   attemptCount, nextRetryAt, lastSuccessDate, lastSuccessAt, lastRunDate, lastRunAt, lastResult } } }
function loadState() {
	try {
		const state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
		if (state && typeof state === 'object' && state.users && typeof state.users === 'object') return state;
	} catch { /* 文件不存在或损坏时按空状态处理 */ }
	return { users: {} };
}

function saveState(state) {
	fs.mkdirSync(DATA_DIR, { recursive: true });
	fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

// 与前端 request.js 的 injectAuthHeader 保持一致的 Authorization 格式
function buildAuthHeader(user) {
	const { userInfo = {}, device = {} } = user;
	const parts = [];
	if (userInfo.token) parts.push(`token=${userInfo.token}`);
	if (userInfo.userid) parts.push(`userid=${userInfo.userid}`);
	if (device.dfid) parts.push(`dfid=${device.dfid}`);
	if (userInfo.t1) parts.push(`t1=${userInfo.t1}`);
	if (device.mid) parts.push(`KUGOU_API_MID=${device.mid}`);
	if (device.guid) parts.push(`KUGOU_API_GUID=${device.guid}`);
	if (device.serverDev) parts.push(`KUGOU_API_DEV=${device.serverDev}`);
	if (device.mac) parts.push(`KUGOU_API_MAC=${device.mac}`);
	return parts.join(';');
}

async function apiGet(pathname, params = {}, auth) {
	const url = new URL(pathname, API_BASE);
	for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
	const response = await fetch(url, {
		headers: { Authorization: auth, Accept: 'application/json' },
		signal: AbortSignal.timeout(15000),
	});
	return response.json().catch(() => ({}));
}

const runningUsers = new Set();

async function runUserOnce(userid, trigger = 'schedule') {
	if (!userid) return { ok: false, message: '缺少 userid' };
	// 全局拦截：该账号已有签到请求在执行（任何途径触发）时，拒绝重复发起，防止风控
	if (runningUsers.has(userid) && trigger !== 'schedule') {
		return { ok: false, blocked: true, message: '该账号正在签到中，请勿重复操作' };
	}
	const state = loadState();
	const user = state.users[userid];
	if (!user?.userInfo?.token) return { ok: false, message: '该账号未保存登录凭据' };
	if (trigger === 'schedule' && !user.enabled) return { ok: false, message: '该账号未启用自动签到' };
	const today = localDateKey();
	if (trigger === 'schedule' && user.lastSuccessDate === today) {
		return { ok: true, message: '今天已签到', skipped: true };
	}
	runningUsers.add(userid);
	try {
		const auth = buildAuthHeader(user);
		const receive = await apiGet('/youth/day/vip', { receive_day: today }, auth);
		let upgrade = null;
		if (receive?.status === 1) {
			await new Promise(resolve => setTimeout(resolve, 500));
			upgrade = await apiGet('/youth/day/vip/upgrade', {}, auth);
		}
		const receiveCode = receive?.error_code;
		// 131001 = 今天已签到，同样视为完成，避免当天重复请求
		const done = receive?.status === 1 || receiveCode === 131001;
		const finishedAt = new Date().toISOString();
		const newState = loadState();
		const current = newState.users[userid];
		if (!current) return { ok: false, message: '该账号凭据已被清除' };
		current.lastRunDate = today;
		current.lastRunAt = finishedAt;
		current.lastResult = {
			trigger,
			receive: { status: receive?.status, error_code: receiveCode, error_msg: receive?.error_msg },
			upgrade: upgrade ? { status: upgrade.status, error_code: upgrade.error_code } : null,
		};
		if (done) {
			current.lastSuccessDate = today;
			current.lastSuccessAt = finishedAt;
		} else if (trigger === 'schedule') {
			// 计划内尝试失败：计数并安排每小时重试；首次+3次重试全部失败后当天放弃
			if (current.attemptDate !== today) {
				current.attemptDate = today;
				current.attemptCount = 0;
			}
			current.attemptCount = (current.attemptCount || 0) + 1;
			current.nextRetryAt = current.attemptCount <= MAX_RETRIES
				? new Date(Date.now() + RETRY_INTERVAL_MS).toISOString()
				: null;
		}
		saveState(newState);
		if (done) {
			console.log(`(OwO) 自动签到完成 userid=${userid} ${today}${receiveCode === 131001 ? '（今天已签到）' : ''}`);
			return { ok: true, message: receiveCode === 131001 ? '今天已签到' : '签到成功', data: current.lastResult };
		}
		const message = receiveCode === 20028 ? '账号风控，请前往手机端领取' : `签到失败：${receive?.error_msg || receiveCode || '未知错误'}`;
		const exhausted = trigger === 'schedule' && current.attemptCount > MAX_RETRIES;
		console.warn(`(XwX) 自动签到失败 userid=${userid} ${today}: ${message}${exhausted ? '（重试次数已用完，今天不再自动签到）' : ''}`);
		return { ok: false, message: exhausted ? `${message}（今天重试次数已用完，不再自动签到）` : message, data: current.lastResult };
	} catch (error) {
		console.error(`(XwX) 自动签到请求异常 userid=${userid}:`, error?.message || error);
		// 网络异常同样计入当天尝试次数，按每小时重试策略处理
		if (trigger === 'schedule') {
			try {
				const newState = loadState();
				const current = newState.users[userid];
				if (current) {
					const today = localDateKey();
					if (current.attemptDate !== today) {
						current.attemptDate = today;
						current.attemptCount = 0;
					}
					current.attemptCount = (current.attemptCount || 0) + 1;
					current.nextRetryAt = current.attemptCount <= MAX_RETRIES
						? new Date(Date.now() + RETRY_INTERVAL_MS).toISOString()
						: null;
					current.lastRunDate = today;
					current.lastRunAt = new Date().toISOString();
					current.lastResult = { trigger, error: String(error?.message || error) };
					saveState(newState);
				}
			} catch { /* 状态写入失败不影响主流程 */ }
		}
		return { ok: false, message: `请求异常：${error?.message || error}` };
	} finally {
		runningUsers.delete(userid);
	}
}

// 每分钟检查：为每个已启用账号安排当天随机首签时刻，到点执行；失败后按 nextRetryAt 每小时重试
async function tick() {
	const today = localDateKey();
	const state = loadState();
	let changed = false;
	const due = [];
	for (const [userid, user] of Object.entries(state.users)) {
		if (!user.enabled || !user.userInfo?.token) continue;
		if (user.lastSuccessDate === today) continue;
		if (user.attemptDate !== today) {
			// 新的一天：重置尝试计数，随机抽取窗口内的首签时刻
			user.attemptDate = today;
			user.attemptCount = 0;
			user.nextRetryAt = null;
			user.scheduledAt = randomScheduledAt(today);
			changed = true;
		}
		if ((user.attemptCount || 0) > MAX_RETRIES) continue; // 当天首次+3次重试均失败，放弃
		const dueAt = (user.attemptCount || 0) === 0 ? user.scheduledAt : user.nextRetryAt;
		if (dueAt && Date.now() >= new Date(dueAt).getTime()) due.push(userid);
	}
	if (changed) saveState(state);
	for (const userid of due) {
		await runUserOnce(userid, 'schedule');
		await new Promise(resolve => setTimeout(resolve, USER_INTERVAL_MS));
	}
}

let ticking = false;
async function guardedTick() {
	if (ticking) return;
	ticking = true;
	try {
		await tick();
	} catch (error) {
		console.error('(XwX) 自动签到调度异常:', error?.message || error);
	} finally {
		ticking = false;
	}
}

function publicUserStatus(userid, user) {
	return {
		userid,
		enabled: !!user.enabled,
		hasCredentials: !!user.userInfo?.token,
		lastSuccessDate: user.lastSuccessDate || null,
		lastSuccessAt: user.lastSuccessAt || null,
		lastRunDate: user.lastRunDate || null,
		lastRunAt: user.lastRunAt || null,
		lastResult: user.lastResult || null,
	};
}

const expressJson = express.json({ limit: '64kb' });

export function setupAutoSignIn(app) {
	// 带 userid 查询单个账号状态；不带则返回所有已配置账号的概览（不含凭据内容）
	app.get('/auto-signin/status', (req, res) => {
		const state = loadState();
		const userid = req.query.userid ? String(req.query.userid) : null;
		if (userid) {
			const user = state.users[userid];
			return res.json({
				supported: true,
				...(user ? publicUserStatus(userid, user) : {
					userid, enabled: false, hasCredentials: false,
					lastSuccessDate: null, lastSuccessAt: null, lastRunDate: null, lastRunAt: null, lastResult: null,
				}),
			});
		}
		res.json({
			supported: true,
			users: Object.entries(state.users).map(([id, user]) => publicUserStatus(id, user)),
		});
	});

	// 按 userid 保存/更新该账号的凭据与开关
	app.post('/auto-signin/config', expressJson, (req, res) => {
		const { enabled, userInfo, device } = req.body || {};
		const userid = String(userInfo?.userid || req.body?.userid || '');
		if (!userid) return res.status(400).json({ ok: false, message: '缺少 userid' });
		const state = loadState();
		const user = state.users[userid] || {};
		if (userInfo && typeof userInfo === 'object') {
			user.userInfo = { token: userInfo.token, userid, t1: userInfo.t1 };
		}
		if (device && typeof device === 'object') {
			user.device = {
				dfid: device.dfid,
				mid: device.mid,
				guid: device.guid,
				serverDev: device.serverDev,
				mac: device.mac,
			};
		}
		if (typeof enabled === 'boolean') user.enabled = enabled;
		if (user.enabled && !user.userInfo?.token) {
			return res.status(400).json({ ok: false, message: '请先保存该账号的登录凭据再启用' });
		}
		state.users[userid] = user;
		saveState(state);
		res.json({ ok: true });
		if (user.enabled) runUserOnce(userid, 'config').catch(() => {});
	});

	app.post('/auto-signin/run', expressJson, async (req, res) => {
		const userid = String(req.body?.userid || '');
		res.json(await runUserOnce(userid, 'manual'));
	});

	app.delete('/auto-signin/credentials', (req, res) => {
		const userid = req.query.userid ? String(req.query.userid) : '';
		if (!userid) return res.status(400).json({ ok: false, message: '缺少 userid' });
		const state = loadState();
		delete state.users[userid];
		saveState(state);
		res.json({ ok: true });
	});

	// 每分钟检查一次计划时刻；容器启动后尽快执行首轮检查
	setTimeout(() => guardedTick(), 5000);
	setInterval(() => guardedTick(), CHECK_INTERVAL_MS);
}
