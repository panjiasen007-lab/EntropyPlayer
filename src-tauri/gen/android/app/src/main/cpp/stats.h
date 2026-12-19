// 统计槽位顺序必须与 Kotlin 侧 UsbDirect.STAT_* 以及 nativeReadStats 的写入顺序一致。
#pragma once

#include <stdint.h>

namespace usbdirect {

enum StatSlot {
    kStatFramesWritten = 0,      // 已写入环形缓冲的帧数
    kStatFramesDelivered,        // 已由 URB 完成确认送达的帧数
    kStatFramesLost,             // 欠载补静音 / 包失败丢弃的帧数
    kStatUrbsSubmitted,          // 已提交 URB 数
    kStatUrbsCompleted,          // 已完成 URB 数
    kStatUrbErrors,              // 包级错误数
    kStatUrbTimeouts,            // 停止时仍未回收的 URB 数
    kStatTransportErrors,        // 传输层错误数（URB 整体失败 / 设备消失）
    kStatRingLevelFrames,        // 环形缓冲当前水位（帧）
    kStatRingCapacityFrames,     // 环形缓冲容量（帧）
    kStatFeedbackPackets,        // 收到的反馈包数
    kStatFeedbackValid,          // 有效反馈值个数
    kStatFeedbackRateQ16,        // 当前生效的反馈速率（16.16 定点，Hz）
    kStatFeedbackStaleMs,        // 距离上一次有效反馈的毫秒数
    kStatLastErrno,              // 最近一次 errno（无则为 0）
    kStatState,                  // 引擎状态，见 StreamState
    kStatUnderrunFrames,         // 播放中欠载补静音的帧数（起播预热 / 暂停期间不计）
    kStatPacketErrorFrames,      // 因等时包错误被丢弃的帧数
    kStatHaltRecoveries,         // 端点 halt（EPIPE）后清 halt 续流的次数
    kStatStuckRecoveries,        // 在飞 URB 长时间无完成时丢弃重提的自愈次数
    kStatForeignUrbs,            // 回收到的、不属于本引擎的 URB 数（同一 fd 上的残留）
    kStatRelocks,                // 流重新初始化（重新锁定 DAC）的次数
    kStatSubmitFailures,         // URB 提交失败（重试后仍失败）的次数
    kStatCount,
};

enum StreamState {
    kStateIdle = 0,
    kStateRunning = 1,
    kStateStopping = 2,
    kStateStopped = 3,
    kStateFailed = 4,
};

}  // namespace usbdirect
