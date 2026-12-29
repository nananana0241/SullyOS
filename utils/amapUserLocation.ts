import { isLocationFix, type LocationFix } from './userLocationPrivacy';
import { wgs84ToAmap } from './amapCoordinates';

export const AMAP_LOCATION_ENDPOINT = 'https://restapi.amap.com/v3/geocode/regeo';

const AMAP_FAILURE_HINTS = {
    key: '高德 Key 无效、过期或已删除，请重新复制有效的 Key。',
    platform: '高德 Key 类型不匹配，请申请「Web服务」Key，不能用「Web端 JS API」。',
    restricted: '高德 Key 的访问限制或签名设置阻止了查询，请到高德控制台检查。',
    permission: '这个高德 Key 没有该接口的权限，请到高德控制台检查 Web服务权限，或提交工单确认权限未过期。',
    quota: '高德查询次数或频率已超限，请稍后重试，或到高德控制台检查额度。',
    // 高德把「境外」请求算成单独一个配额池，跟国内请求分开计且额度通常很小（infocode 10045，
    // USER_ABROAD_DAILY_QUERY_OVER_LIMIT）。人在境外（或设备被判定为境外网络）查询几次就可能
    // 触发，不是 Key 本身坏了，第二天配额重置后又能用——这类反复出现的情况要和普通 quota 分开提示，
    // 否则用户会一直按「Key 坏了」去排查。
    abroadQuota: '高德的境外服务每日额度已超限（这个额度和国内请求分开算，通常很小），请稍后或次日重试，或到高德控制台提升境外额度。',
    empty: '高德没有返回可用地址，请稍后重试。',
    network: '高德地点查询失败，请检查网络后重试。',
    response: '高德没有返回有效地点，请检查 Key 或稍后重试。',
};
export class AmapLocationError extends Error {
    // code：高德原始 infocode（如 10044），不是 data.info 那段文字——info 字段原样回显请求参数，
    // 不安全，不往外带；infocode 只是个固定错误码，带出来方便用户照着高德文档查到底是哪一类问题
    // （尤其是下面这几类归类之外、新出现的码，旧版本只会提示一句看不出原因的「检查 Key 或稍后重试」）。
    constructor(public readonly reason: keyof typeof AMAP_FAILURE_HINTS, public readonly code?: string) {
        super(code ? `${AMAP_FAILURE_HINTS[reason]}（高德错误码 ${code}）` : AMAP_FAILURE_HINTS[reason]);
    }
}

function amapResponseError(data: any): AmapLocationError {
    const raw = data?.infocode;
    const code: string | undefined = raw === undefined || raw === null ? undefined : String(raw);
    const is = (...codes: string[]) => code !== undefined && codes.includes(code);
    if (is('10001', '10013')) return new AmapLocationError('key', code);
    if (is('10009')) return new AmapLocationError('platform', code);
    if (is('10005', '10006', '10007', '10008')) return new AmapLocationError('restricted', code);
    if (is('10002', '10012', '10041')) return new AmapLocationError('permission', code);
    // 10045 = USER_ABROAD_DAILY_QUERY_OVER_LIMIT，必须在 quota 判断之前单独拦截，否则会先被
    // 下面更宽的 quota 分支吞掉（10044 账号总额超限归 quota 没问题，但 10045 是境外额度，原因不同）。
    if (is('10045')) return new AmapLocationError('abroadQuota', code);
    if (is('10003', '10004', '10010', '10014', '10044')) return new AmapLocationError('quota', code);
    return new AmapLocationError('response', code);
}

export function buildAmapLocationUrl(fix: LocationFix, key: string): string {
    if (!isLocationFix(fix) || !/^[a-zA-Z0-9_-]{1,128}$/.test(key)) throw new Error('高德定位参数无效');
    const [longitude, latitude] = wgs84ToAmap(fix.longitude, fix.latitude);
    const url = new URL(AMAP_LOCATION_ENDPOINT);
    url.searchParams.set('key', key);
    url.searchParams.set('location', `${longitude.toFixed(6)},${latitude.toFixed(6)}`);
    url.searchParams.set('extensions', 'all');
    url.searchParams.set('radius', '300');
    url.searchParams.set('output', 'JSON');
    return url.href;
}

/** 直接请求高德的 JSON 接口（响应带跨域头）。不加载也不执行第三方脚本，不带 cookie 与来源页。 */
export async function queryAmapLocation(fix: LocationFix, key: string, signal: AbortSignal): Promise<unknown> {
    const url = buildAmapLocationUrl(fix, key);
    if (signal.aborted) throw new Error('定位查询已取消');
    try {
        const response = await fetch(url, { signal, credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store' });
        if (!response.ok) throw new Error('status');
        return await response.json();
    } catch {
        if (signal.aborted) throw new Error('定位查询已取消');
        throw new AmapLocationError('network');
    }
}

const placeText = (value: unknown): string => typeof value === 'string' ? value.replace(/[\r\n<>]/g, ' ').trim().slice(0, 240) : '';

export function parseAmapLocation(data: any): string {
    if (String(data?.status) !== '1' || !data.regeocode) throw amapResponseError(data);
    const geo = data.regeocode;
    const address = placeText(geo.formatted_address) || [...new Set([
        geo.addressComponent?.province, geo.addressComponent?.city, geo.addressComponent?.district,
        geo.addressComponent?.township, geo.addressComponent?.streetNumber?.street, geo.addressComponent?.streetNumber?.number,
    ].map(placeText).filter(Boolean))].join('');
    if (!address) throw new AmapLocationError('empty');
    const nearest = Array.isArray(geo.pois) ? geo.pois
        .filter((poi: any) => placeText(poi?.name) && (typeof poi.distance === 'number' || typeof poi.distance === 'string') && String(poi.distance).trim() !== '' && Number.isFinite(Number(poi.distance)) && Number(poi.distance) >= 0 && Number(poi.distance) <= 100)
        .sort((a: any, b: any) => Number(a.distance) - Number(b.distance))[0] : undefined;
    return `${address}${nearest && !address.includes(placeText(nearest.name)) ? `；附近地点：${placeText(nearest.name)}` : ''}`;
}
