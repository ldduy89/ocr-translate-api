import { createGeminiKey, deleteGeminiKey, keysEnabled } from './gkeys.js';
import {
  getUserById, getBalance, wantedKeyType, claimGeminiKey, swapGeminiKey,
  gcpKeyOfUser, deleteGcpKeyRecord, setGeminiKey,
} from './db.js';

const inflight = new Map(); // userId -> Promise: không tạo hai lần cùng lúc cho một user
const cooldown = new Map(); // userId -> thời điểm được thử lại sau khi lỗi

// Đảm bảo user có key đúng loại. Trả về Promise khi đang/vừa bắt đầu xử lý, hoặc null nếu không cần/không thể.
// - User chưa có key: tạo key. Loại project theo số dư: có lượt đã mua (paid) thì 'paid', còn lại 'free'
//   (user mới chỉ có lượt tặng nên nhận key 'free').
// - User đã nạp lượt (paid > 0) mà key hiện tại do server tạo ở project 'free': tạo key 'paid' mới, đổi sang key đó,
//   rồi xoá key cũ. Key đã là 'paid' hoặc key gán tay (server không biết loại) thì giữ nguyên.
// Không bao giờ ném lỗi: lỗi chỉ được ghi log và thử lại ở lần gọi sau (cách nhau 60 giây).
export function provisionKey(userId, log) {
  const user = getUserById(userId);
  if (!user) return null;
  if (getBalance(userId) <= 0) return null; // hết lượt thì không tạo key (key đã bị xoá lúc hết lượt)
  const type = wantedKeyType(userId);

  let oldLink = null;
  if (user.gemini_key) {
    oldLink = user.gemini_key_name ? gcpKeyOfUser(userId) : null;
    const needUpgrade = type === 'paid' && oldLink && oldLink.key_name === user.gemini_key_name && oldLink.type === 'free';
    if (!needUpgrade) return null;
  }
  if (!keysEnabled(type)) return null;
  if (inflight.has(userId)) return inflight.get(userId);
  if ((cooldown.get(userId) || 0) > Date.now()) return null;

  const p = (async () => {
    try {
      const { name, keyString, cfg } = await createGeminiKey(userId, type);
      if (!oldLink) {
        if (!claimGeminiKey(userId, keyString, name, cfg.id)) {
          await deleteGeminiKey(name, cfg).catch(() => {}); // user đã có key do yêu cầu khác: bỏ key thừa
        }
        return;
      }
      // Nâng cấp free -> paid: có key mới rồi mới đổi và xoá key cũ, nên user không bao giờ bị thiếu key
      if (!swapGeminiKey(userId, oldLink.key_name, keyString, name, cfg.id)) {
        await deleteGeminiKey(name, cfg).catch(() => {}); // key của user đã đổi giữa chừng: bỏ key mới
        return;
      }
      log.info({ userId, project: cfg.gcpProjectId }, 'đã đổi sang key paid');
      try {
        await deleteGeminiKey(oldLink.key_name, { id: oldLink.gcp_config_id, gcpProjectId: oldLink.gcpProjectId, gcpSaJson: oldLink.gcpSaJson });
        deleteGcpKeyRecord(oldLink.key_name);
      } catch (err) {
        // Key cũ còn trên Google: bản ghi gcp_keys được giữ lại (user_id = NULL) để còn theo dõi/xoá tay
        log.error({ err: err.message, userId, key: oldLink.key_name }, 'xoá key free cũ trên Google thất bại');
      }
    } catch (err) {
      cooldown.set(userId, Date.now() + 60_000);
      log.error({ err: err.message, userId, type }, 'tạo key Gemini thất bại');
    } finally {
      inflight.delete(userId);
    }
  })();
  inflight.set(userId, p);
  return p;
}

// Hết lượt: xoá key của user trên Google (nếu do server tạo) rồi xoá trong DB.
// Nếu xoá trên Google lỗi thì giữ nguyên bản ghi để lần sau thử lại, không xoá DB trước.
// Key gán thủ công (không có bản ghi gcp_keys) không xoá được trên Google nên chỉ gỡ khỏi DB.
export async function revokeKey(userId, log) {
  const user = getUserById(userId);
  if (!user || !user.gemini_key) return true;
  const link = gcpKeyOfUser(userId);
  if (user.gemini_key_name && link) {
    try {
      await deleteGeminiKey(user.gemini_key_name, { id: link.gcp_config_id, gcpProjectId: link.gcpProjectId, gcpSaJson: link.gcpSaJson });
    } catch (err) {
      log.error({ err: err.message, userId }, 'xoá key Gemini trên Google thất bại, sẽ thử lại');
      return false;
    }
    deleteGcpKeyRecord(user.gemini_key_name);
  }
  setGeminiKey(userId, null);
  log.info({ userId }, 'đã xoá key Gemini vì hết lượt');
  return true;
}
