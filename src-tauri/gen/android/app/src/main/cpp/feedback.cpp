#include "feedback.h"

#include <cstddef>

namespace usbdirect {

namespace {

// 反馈值的小端读取；长度不足时按 0 处理。
uint32_t ReadFeedbackValue(const uint8_t* data, int length) {
    uint32_t value = 0;
    for (int i = 0; i < length && i < 4; ++i) {
        value |= static_cast<uint32_t>(data[i]) << (8 * i);
    }
    if (length == 3) {
        value &= 0x00FFFFFFu;  // 10.14 定点（3 字节）
    } else if (length == 4) {
        value &= 0x0FFFFFFFu;  // 16.16 / 扩展格式（4 字节取低 28 位）
    }
    return value;
}

}  // namespace

uint32_t FeedbackTracker::Median() const {
    uint32_t sorted[kWindow];
    for (int i = 0; i < kWindow; ++i) {
        sorted[i] = window_[i];
    }
    for (int i = 1; i < kWindow; ++i) {
        const uint32_t key = sorted[i];
        int j = i - 1;
        while (j >= 0 && sorted[j] > key) {
            sorted[j + 1] = sorted[j];
            --j;
        }
        sorted[j + 1] = key;
    }
    return sorted[kWindow / 2];
}

bool FeedbackTracker::Update(const uint8_t* data, int length, uint64_t nowNs) {
    ++packets_;
    if (data == nullptr || length < 3) {
        return false;
    }
    const uint32_t raw = ReadFeedbackValue(data, length);
    if (raw == 0) {
        return false;
    }
    // 名义反馈值：高速按「每微帧样本数 × 16.16」，全速按「每毫秒样本数 × 16.16」。
    const uint64_t nominal = highSpeed_ ? (((static_cast<uint64_t>(nominalRateHz_) << 10) + 62) / 125)
                                        : (((static_cast<uint64_t>(nominalRateHz_) << 13) + 62) / 125);
    if (nominal == 0) {
        return false;
    }
    uint64_t value = raw;
    if (!shiftValid_) {
        // 首次测量：把原始值移进名义窗口并缓存移位量。
        int shift = 0;
        while (value < nominal * 3 / 4 && shift < 40) {
            value <<= 1;
            ++shift;
        }
        while (value > nominal * 3 / 2 && shift > -40) {
            value >>= 1;
            --shift;
        }
        shift_ = shift;
        shiftValid_ = true;
    } else if (shift_ >= 0) {
        value = static_cast<uint64_t>(raw) << shift_;
    } else {
        value = static_cast<uint64_t>(raw) >> -shift_;
    }
    if (value < nominal * 7 / 8 || value > nominal * 3 / 2) {
        // 越界说明移位量猜错或设备换了量纲：重置后重新测量。
        shiftValid_ = false;
        return false;
    }
    // 反算实际采样率：高速 v × 125 / 1024，全速 v × 125 / 8192。
    const uint64_t divisor = highSpeed_ ? 1024 : 8192;
    const uint64_t rateQ32 = (value * 125ull << 32) / divisor;
    const uint64_t rate = (value * 125ull) / divisor;
    if (rate == 0) {
        return false;
    }
    window_[index_] = static_cast<uint32_t>(rate);
    windowQ32_[index_] = rateQ32;
    index_ = (index_ + 1) % kWindow;
    if (count_ < kWindow) {
        ++count_;
    }
    rateHz_ = Median();
    // Q32 取窗口中位数对应的定点值，避免整数中位带来的抖动。
    uint64_t q32[kWindow];
    for (int i = 0; i < kWindow; ++i) {
        q32[i] = windowQ32_[i];
    }
    for (int i = 1; i < kWindow; ++i) {
        const uint64_t key = q32[i];
        int j = i - 1;
        while (j >= 0 && q32[j] > key) {
            q32[j + 1] = q32[j];
            --j;
        }
        q32[j + 1] = key;
    }
    rateQ32_ = q32[kWindow / 2];
    lastValidNs_ = nowNs;
    ++validCount_;
    return true;
}

}  // namespace usbdirect
