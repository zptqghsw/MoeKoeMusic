import fs from 'node:fs';
import path from 'node:path';
import express from 'express';

// 每日自动签到（服务端，多用户）：
// 凭据与开关按 userid 分别保存在容器数据目录，容器运行期间每天为每个已启用账号各领取一次 VIP。
// 签到接口与前端手动签到一致：/youth/day/vip（领取1天畅听VIP）+ /youth/day/vip/upgrade（升级概念版）。

const API_BASE = process.env.AUTO_SIGNIN_API || 'http://127.0.0.1:6521';
const DATA_DIR = process.env.AUTO_SIGNIN_DATA_DIR || path.join(process.cwd(), 'data');
const STATE_FILE = path.join(DATA_DIR, 'auto-signin.json');
const TZ_OFFSET_MINUTES = Number(process.env.TZ_OFFSET_MINUTES ?? 480); // 默认 UTC+8
const CHECK_INTERVAL_MS = 10 * 60 * 1000;
const STARTUP_DELAY_MS = 15 * 1000;
const USER_INTERVAL_MS = 3000; // 多账号依次签到时的间隔，降低风控概率

function localDateKey(date = new Date()) {
	return new Date(date.getTime() + TZ_OFFSET_MINUTES * 60 * 1000).toISOString().slice(0, 10);
}

// 状态结构：{ users: { [userid]: { userInfo, device, enabled, lastSuccessDate, lastRunDate, lastRunAt, lastResult } } }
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
		const newState = loadState();
		const current = newState.users[userid];
		if (!current) return { ok: false, message: '该账号凭据已被清除' };
		current.lastRunDate = today;
		current.lastRunAt = new Date().toISOString();
		current.lastResult = {
			trigger,
			receive: { status: receive?.status, error_code: receiveCode, error_msg: receive?.error_msg },
			upgrade: upgrade ? { status: upgrade.status, error_code: upgrade.error_code } : null,
		};
		if (done) current.lastSuccessDate = today;
		saveState(newState);
		if (done) {
			console.log(`(OwO) 自动签到完成 userid=${userid} ${today}${receiveCode === 131001 ? '（今天已签到）' : ''}`);
			return { ok: true, message: receiveCode === 131001 ? '今天已签到' : '签到成功', data: current.lastResult };
		}
		const message = receiveCode === 20028 ? '账号风控，请前往手机端领取' : `签到失败：${receive?.error_msg || receiveCode || '未知错误'}`;
		console.warn(`(XwX) 自动签到失败 userid=${userid} ${today}: ${message}`);
		return { ok: false, message, data: current.lastResult };
	} catch (error) {
		console.error(`(XwX) 自动签到请求异常 userid=${userid}:`, error?.message || error);
		return { ok: false, message: `请求异常：${error?.message || error}` };
	} finally {
		runningUsers.delete(userid);
	}
}

let sweeping = false;

async function runAll(trigger = 'schedule') {
	if (sweeping) return;
	sweeping = true;
	try {
		const today = localDateKey();
		const users = loadState().users;
		for (const [userid, user] of Object.entries(users)) {
			if (!user.enabled || !user.userInfo?.token) continue;
			if (user.lastSuccessDate === today) continue;
			await runUserOnce(userid, trigger);
			await new Promise(resolve => setTimeout(resolve, USER_INTERVAL_MS));
		}
	} finally {
		sweeping = false;
	}
}

function publicUserStatus(userid, user) {
	return {
		userid,
		enabled: !!user.enabled,
		hasCredentials: !!user.userInfo?.token,
		lastSuccessDate: user.lastSuccessDate || null,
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
					lastSuccessDate: null, lastRunDate: null, lastRunAt: null, lastResult: null,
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

	// 启动后稍等 API 服务就绪再试一次，之后每 10 分钟遍历一次（当天已成功的账号跳过）
	setTimeout(() => runAll('startup').catch(() => {}), STARTUP_DELAY_MS);
	setInterval(() => runAll('schedule').catch(() => {}), CHECK_INTERVAL_MS);
}
