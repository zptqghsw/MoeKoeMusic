import { get } from './request';

// 统一的每日 VIP 签到工具：
// 1. 全局校验——按账号记录当天是否已成功，任何途径当天成功后再次签到都会被拦截，防止频繁请求触发风控；
// 2. 固定流程——先领 1 天畅听 VIP（/youth/day/vip），再升级概念版（/youth/day/vip/upgrade）。

export function todayKey() {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

const recordKey = (userid) => `youthVipSigned:${userid || 'anonymous'}`;

// 当天是否已成功签到（读取全局记录）
export function hasSignedToday(userid) {
    try {
        return localStorage.getItem(recordKey(userid)) === todayKey();
    } catch {
        return false;
    }
}

// 标记当天已成功（服务端自动签到成功后也会调用，保证各途径记录一致）
export function markSignedToday(userid) {
    try {
        localStorage.setItem(recordKey(userid), todayKey());
    } catch { /* 存储不可用时忽略 */ }
}

// 执行统一签到流程。
// 返回 { ok, blocked, already, message, upgraded }：
// - blocked=true 表示被全局校验拦截（当天已有成功记录），未发起任何请求；
// - already=true 表示接口返回"今天已签到"（131001），同样计入当天成功。
export async function claimYouthVip(userid) {
    if (hasSignedToday(userid)) {
        return { ok: true, blocked: true, message: '今天已签到，请勿重复操作' };
    }
    try {
        const receive = await get('/youth/day/vip', { receive_day: todayKey() });
        if (receive?.status === 1) {
            await new Promise(resolve => setTimeout(resolve, 500));
            let upgraded = false;
            let upgradeMessage = '';
            try {
                const upgrade = await get('/youth/day/vip/upgrade');
                upgraded = upgrade?.status === 1;
                if (!upgraded) upgradeMessage = upgrade?.error_msg || '';
            } catch (error) {
                upgradeMessage = error?.response?.data?.error_msg || '升级概念版失败';
            }
            markSignedToday(userid);
            return {
                ok: true,
                upgraded,
                message: upgraded ? '签到成功，已获得1天概念版VIP' : `已领取1天畅听VIP${upgradeMessage ? `（${upgradeMessage}）` : '（升级概念版未成功）'}`,
            };
        }
        return { ok: false, message: receive?.error_msg || '领取VIP失败' };
    } catch (error) {
        const code = error?.response?.data?.error_code;
        if (code === 131001) {
            markSignedToday(userid);
            return { ok: true, already: true, message: '你今天已经签到过了' };
        }
        if (code === 20028) {
            return { ok: false, message: '当前账号风控,请前往手机端领取' };
        }
        return { ok: false, message: error?.response?.data?.error_msg || `获取VIP失败-${code ?? '网络错误'}` };
    }
}
