#include "stream_engine.h"

#include <errno.h>
#include <linux/usbdevice_fs.h>
#include <sys/resource.h>
#include <time.h>

#include <cstring>

namespace usbdirect {

namespace {

uint64_t NowNs() {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return static_cast<uint64_t>(ts.tv_sec) * 1000000000ull + static_cast<uint64_t>(ts.tv_nsec);
}

// 在飞 URB 这么久没有任何完成，就认为内核侧卡住（端点 halt / 主机控制器丢调度），
// 主动丢弃并重提，避免整条流静默到用户手动暂停恢复。
constexpr uint64_t kStuckTimeoutNs = 400000000ull;
// 两次自愈之间的最小间隔，防止自愈本身变成抖动源。
constexpr uint64_t kRecoverCooldownNs = 500000000ull;
// 连续传输层错误上限：偶发错误可以自愈，持续失败才判定链路断开。
constexpr int kMaxConsecutiveTransportErrors = 32;

}  // namespace

StreamEngine* StreamEngine::Create(const StreamConfig& config) {
    if (config.fd < 0) return nullptr;
    if (config.rateHz == 0 || config.frameBytes == 0) return nullptr;
    if (config.maxPacketBytes < config.frameBytes) return nullptr;
    if (config.packetsPerUrb == 0 || config.urbCount == 0 || config.ringFrames == 0) return nullptr;

    auto* engine = new StreamEngine(config);
    if (!engine->transport_.Open(config.fd)) {
        delete engine;
        return nullptr;
    }
    engine->ring_.Init(config.ringFrames, config.frameBytes);
    engine->scheduler_.Init(config.rateHz, config.serviceIntervalUs,
                            config.maxPacketBytes / config.frameBytes);
    engine->feedback_.Init(config.rateHz, config.serviceIntervalUs);

    for (uint32_t i = 0; i < config.urbCount; ++i) {
        IsoUrb* holder = engine->transport_.AllocIso(
            config.outEndpoint, static_cast<int>(config.packetsPerUrb),
            static_cast<int>(config.maxPacketBytes), false);
        if (holder == nullptr) {
            engine->FreeUrbs();
            delete engine;
            return nullptr;
        }
        holder->owner = engine;
        engine->dataUrbs_.push_back(holder);
    }
    if (config.feedbackEndpoint != 0 && config.feedbackPacketBytes >= 3) {
        const int packets = config.feedbackIntervalUs == 0
                                ? 1
                                : static_cast<int>(32000 / config.feedbackIntervalUs > 0
                                                       ? 32000 / config.feedbackIntervalUs
                                                       : 1);
        for (int i = 0; i < 2; ++i) {
            IsoUrb* holder = engine->transport_.AllocIso(
                config.feedbackEndpoint, packets, static_cast<int>(config.feedbackPacketBytes), true);
            if (holder == nullptr) {
                engine->FreeUrbs();
                delete engine;
                return nullptr;
            }
            holder->owner = engine;
            engine->feedbackUrbs_.push_back(holder);
        }
    }
    return engine;
}

StreamEngine::StreamEngine(const StreamConfig& config) : config_(config) {}

StreamEngine::~StreamEngine() {
    Stop(500);
    Destroy();
}

bool StreamEngine::Start() {
    if (state_.load() != kStateIdle) return false;
    state_.store(kStateRunning);
    thread_ = std::thread(&StreamEngine::ThreadMain, this);
    return true;
}

void StreamEngine::SetRunning(bool running) { running_.store(running); }

int StreamEngine::Write(const uint8_t* data, int size) {
    if (state_.load() != kStateRunning) return -1;
    const int accepted = ring_.Write(data, size);
    if (accepted > 0) {
        framesWritten_.fetch_add(accepted / static_cast<int>(config_.frameBytes));
    }
    return accepted;
}

void StreamEngine::MarkEndOfStream() { endOfStream_.store(true); }

bool StreamEngine::Stop(int timeoutMs) {
    const int current = state_.load();
    if (current == kStateIdle) return true;
    if (current == kStateStopped) return pending_.load() == 0;
    state_.store(kStateStopping);
    stopRequested_.store(true);
    stopDeadlineNs_ = NowNs() + static_cast<uint64_t>(timeoutMs > 0 ? timeoutMs : 0) * 1000000ull;
    for (IsoUrb* holder : dataUrbs_) transport_.Discard(holder);
    for (IsoUrb* holder : feedbackUrbs_) transport_.Discard(holder);
    if (thread_.joinable()) thread_.join();
    state_.store(kStateStopped);
    return pending_.load() == 0;
}

void StreamEngine::FreeUrbs() {
    for (IsoUrb* holder : dataUrbs_) transport_.FreeIso(holder);
    for (IsoUrb* holder : feedbackUrbs_) transport_.FreeIso(holder);
    dataUrbs_.clear();
    feedbackUrbs_.clear();
}

bool StreamEngine::Destroy() {
    if (destroyed_) return true;
    const int current = state_.load();
    if (current != kStateIdle && current != kStateStopped) return false;
    if (pending_.load() != 0) return false;
    FreeUrbs();
    ring_.Clear();
    destroyed_ = true;
    return true;
}

void StreamEngine::NoteTransportError(int err) {
    transportErrors_.fetch_add(1);
    if (err != 0) lastErrno_.store(err);
    if (++consecutiveTransportErrors_ > kMaxConsecutiveTransportErrors) {
        // 持续失败说明链路真的断了（不是偶发包错误）：停止补 URB，交给上层重建会话。
        if (state_.load() != kStateFailed) {
            failedDeadlineNs_ = NowNs() + 1000000000ull;  // 最多再等 1 秒回收 URB
        }
        state_.store(kStateFailed);
        return;
    }
    if (err == EPIPE) {
        // 端点被 halt：清 halt 后继续补 URB。此前直接判失败会让播放彻底静音，
        // 只能靠暂停 / 恢复重建会话才出声（实机「放着放着没声音」的主因）。
        if (transport_.ClearHalt(config_.outEndpoint)) {
            haltRecoveries_.fetch_add(1);
        }
        return;
    }
    if (err == ENODEV || err == ESHUTDOWN) {
        // 设备被拔出或总线复位：无法自愈。
        if (state_.load() != kStateFailed) {
            failedDeadlineNs_ = NowNs() + 1000000000ull;
        }
        state_.store(kStateFailed);
    }
}

bool StreamEngine::SubmitUrb(IsoUrb* holder) {
    // 提交失败时缓冲已经填好，立刻原样重试（不 sleep：实时线程任何等待都会拖垮整条流）。
    for (int attempt = 0; attempt < 3; ++attempt) {
        if (transport_.Submit(holder)) {
            urbsSubmitted_.fetch_add(1);
            pending_.fetch_add(1);
            return true;
        }
        if (holder->error == EFAULT && !holder->inFlight && holder->rebuilds < 3) {
            // EFAULT = 内核读不到这块 URB 的用户内存（实测一次会话出现 2666 次，
            // 每次丢掉 8 ms 音频）。换一块全新的 URB 与缓冲再试，内容原样保留。
            // 换内存要在实时线程里分配，所以每个 URB 最多换 3 次，之后只记失败不再分配。
            if (transport_.Rebuild(holder)) {
                holder->rebuilds++;
                continue;
            }
        }
        if (holder->error == ENODEV || holder->error == ESHUTDOWN) break;  // 设备没了，重试无意义
    }
    NoteTransportError(holder->error);
    submitFailures_.fetch_add(1);
    if (!holder->isFeedback) {
        // 仍然失败：把这一组帧如实计入丢帧，保证「已写入 = 已送达 + 丢失 + 缓冲」。
        int64_t frames = 0;
        for (int i = 0; i < holder->packets; ++i) {
            frames += static_cast<int64_t>(holder->urb->iso_frame_desc[i].length) / config_.frameBytes;
        }
        if (frames > holder->realFrames) frames = holder->realFrames;
        packetErrorFrames_.fetch_add(frames);
        framesLost_.fetch_add(frames);
        if (config_.dsdMode == 1) dopMarkerPhase_ = dopLastDelivered_ == 0x05;
    }
    return false;
}

void StreamEngine::FillDopSilence(uint8_t* dst, uint32_t frames) {
    const uint32_t channels = config_.channels == 0 ? 1 : config_.channels;
    const uint32_t sampleBytes = config_.sampleBytes >= 3 ? config_.sampleBytes : 3;
    for (uint32_t frame = 0; frame < frames; ++frame) {
        const uint8_t marker = dopMarkerPhase_ ? 0xFA : 0x05;
        dopMarkerPhase_ = !dopMarkerPhase_;
        for (uint32_t channel = 0; channel < channels; ++channel) {
            uint8_t* slot = dst + (static_cast<size_t>(frame) * channels + channel) * sampleBytes;
            std::memset(slot, 0, sampleBytes);
            // DoP 24-bit 帧在容器里左对齐：24-bit 容器直接写，32-bit 容器低 8 位补零。
            const uint32_t at = sampleBytes - 3;
            slot[at] = 0x69;      // DSD 静音图案
            slot[at + 1] = 0x69;
            slot[at + 2] = marker;
        }
    }
}

void StreamEngine::AlignDopMarkers(uint8_t* dst, uint32_t frames) {
    if (frames == 0) return;
    const uint32_t channels = config_.channels == 0 ? 1 : config_.channels;
    const uint32_t sampleBytes = config_.sampleBytes >= 3 ? config_.sampleBytes : 3;
    for (uint32_t frame = 0; frame < frames; ++frame) {
        uint8_t* base = dst + static_cast<size_t>(frame) * config_.frameBytes;
        const uint8_t expected = dopMarkerPhase_ ? 0xFA : 0x05;
        // 环形缓冲里的 DoP 相位可能与本引擎上一帧不同（起播预热静音、暂停恢复、
        // 解码器重新开流），不交替就会让 DAC 掉 DSD 锁定甚至爆音。
        // 只改标记字节，DSD 负载不动；帧内各声道保持同一个标记。
        for (uint32_t channel = 0; channel < channels; ++channel) {
            base[channel * sampleBytes + (sampleBytes - 1)] = expected;
        }
        dopMarkerPhase_ = !dopMarkerPhase_;
    }
}

void StreamEngine::FillDataUrb(IsoUrb* holder) {
    // 等时 OUT 缓冲必须「包数据首尾相接」，内核按 iso_frame_desc[i].length 累加偏移。
    int offset = 0;
    const bool running = running_.load();
    holder->realFrames = 0;
    // 每个等时包按「额定帧数」填满，绝不发 0 长度包（部分 DAC 会因此掉锁定）。
    for (int i = 0; i < holder->packets; ++i) {
        uint32_t frames = scheduler_.Next();
        if (frames == 0) {
            frames = 1;
        }
        uint32_t bytes = frames * config_.frameBytes;
        if (bytes > static_cast<uint32_t>(holder->packetBytes)) {
            frames = static_cast<uint32_t>(holder->packetBytes) / config_.frameBytes;
            bytes = frames * config_.frameBytes;
        }
        uint32_t got = 0;
        if (running && frames > 0) {
            got = ring_.Read(holder->buffer + offset, frames);
            if (got > 0 && config_.dsdMode == 1) {
                AlignDopMarkers(holder->buffer + offset, got);
            }
        }
        holder->realFrames += static_cast<int64_t>(got);
        if (got < frames) {
            // 欠载或未运行：补静音并计为丢帧，保证 DAC 时钟保持锁定。
            uint8_t* dst = holder->buffer + offset + static_cast<size_t>(got) * config_.frameBytes;
            const uint32_t missing = frames - got;
            if (config_.dsdMode == 1) {
                // DoP 必须保持标记逐帧交替；补零会让 DAC 立刻掉 DSD 锁定并产生爆音。
                FillDopSilence(dst, missing);
            } else if (config_.dsdMode == 2) {
                // 原生 DSD：补 0x69 静音位流（补零在部分 DAC 上会表现为爆音或掉锁）。
                std::memset(dst, 0x69, static_cast<size_t>(missing) * config_.frameBytes);
            } else {
                std::memset(dst, 0, static_cast<size_t>(missing) * config_.frameBytes);
            }
            // 只有播放中的欠载才算丢帧：起播预热 / 暂停期间补静音是正常行为，
            // 此前把它计入丢帧会让 DSD256 一开声就凭空多出几万帧「丢帧」。
            if (running) {
                underrunFrames_.fetch_add(missing);
                framesLost_.fetch_add(missing);
            }
        }
        holder->urb->iso_frame_desc[i].length = static_cast<unsigned int>(bytes);
        offset += static_cast<int>(bytes);
    }
    holder->urb->buffer_length = offset;
}

void StreamEngine::HandleCompleted(IsoUrb* holder) {
    urbsCompleted_.fetch_add(1);
    pending_.fetch_sub(1);
    const int urbStatus = holder->urb->status;
    if (urbStatus == 0) consecutiveTransportErrors_ = 0;
    if (urbStatus < 0 && -urbStatus != EXDEV) {
        // URB 整体失败（自愈丢弃 / 设备异常）：包级状态不可信，整组帧按丢失计，
        // 不能因为 desc.status 仍是 0 就把它算成「已送达」。
        // 注意 -EXDEV 不走这里：等时 URB 只要有一个包出错，内核就把整体状态置为 -EXDEV，
        // 那属于包级错误，由下面的逐包统计负责。
        NoteTransportError(-urbStatus);
        if (!holder->isFeedback) {
            int64_t frames = 0;
            for (int i = 0; i < holder->packets; ++i) {
                frames += static_cast<int64_t>(holder->urb->iso_frame_desc[i].length) / config_.frameBytes;
            }
            // 只算真正来自音频数据的帧：补的静音丢了不算丢帧。
            if (frames > holder->realFrames) frames = holder->realFrames;
            urbErrors_.fetch_add(1);
            packetErrorFrames_.fetch_add(frames);
            framesLost_.fetch_add(frames);
        }
        if (config_.dsdMode == 1) dopMarkerPhase_ = dopLastDelivered_ == 0x05;
        return;
    }
    if (holder->isFeedback) {
        int offset = 0;
        for (int i = 0; i < holder->packets; ++i) {
            const struct usbdevfs_iso_packet_desc& desc = holder->urb->iso_frame_desc[i];
            const int actual = static_cast<int>(desc.actual_length);
            if (desc.status != 0) {
                urbErrors_.fetch_add(1);
                lastErrno_.store(-desc.status);
            } else if (actual >= 3) {
                if (feedback_.Update(holder->buffer + offset, actual, NowNs())) {
                    scheduler_.SetRateQ32(feedback_.RateQ32());
                }
            }
            offset += holder->packetBytes;
        }
        return;
    }
    int offset = 0;
    int64_t realLeft = holder->realFrames;
    for (int i = 0; i < holder->packets; ++i) {
        const struct usbdevfs_iso_packet_desc& desc = holder->urb->iso_frame_desc[i];
        const int64_t frames = static_cast<int64_t>(desc.length) / config_.frameBytes;
        // 本包里真正来自音频数据的帧数：预热 / 暂停期间补的静音不算「送达」，
        // 否则已送达会超过已写入（截图里已经出现这种假象）。
        const int64_t real = frames < realLeft ? frames : realLeft;
        realLeft -= real;
        if (desc.status == 0) {
            framesDelivered_.fetch_add(real);
            if (config_.dsdMode == 1 && frames > 0) {
                // 记下 DAC 真正收到的最后一帧标记：包出错丢帧后必须按它重新对齐相位，
                // 否则 DAC 会连续看到两个相同标记 → 掉锁并「滋」一声。
                const uint32_t sampleBytes = config_.sampleBytes >= 3 ? config_.sampleBytes : 3;
                dopLastDelivered_ = holder->buffer[offset + static_cast<size_t>(frames - 1) * config_.frameBytes +
                                                 (sampleBytes - 1)];
            }
        } else {
            urbErrors_.fetch_add(1);
            packetErrorFrames_.fetch_add(real);
            framesLost_.fetch_add(real);
            lastErrno_.store(-desc.status);
        }
        offset += static_cast<int>(desc.length);
    }
    // 只有真的丢了包才重新对齐相位。
    // 正常完成时发送相位必须严格跟随「写入序列」：在途还有二十几个 URB 已经写好，
    // 若每次回收都按「最后送达帧」重设相位，会把后续写入的相位整体翻转，
    // DAC 就会周期性看到两个相同标记 → 掉锁卡顿（与采样率无关，DoP 各挡位都会中招）。
    bool anyLost = false;
    for (int i = 0; i < holder->packets; ++i) {
        if (holder->urb->iso_frame_desc[i].status != 0) {
            anyLost = true;
            break;
        }
    }
    if (config_.dsdMode == 1 && anyLost) dopMarkerPhase_ = dopLastDelivered_ == 0x05;
}

void StreamEngine::RelockStream() {
    // 先丢弃在飞 URB（内核随后以错误状态完成它们），再把接口切回备用设置 0 再切回来：
    // DAC 只有在数据流重新建立时才会重新锁定，这是用户手动「暂停一下再恢复」的 USB 层等价动作。
    for (IsoUrb* holder : dataUrbs_) transport_.Discard(holder);
    for (IsoUrb* holder : feedbackUrbs_) transport_.Discard(holder);
    if (config_.altSetting != 0) {
        transport_.SetInterface(config_.interfaceNumber, 0);
        transport_.SetInterface(config_.interfaceNumber, config_.altSetting);
    }
    transport_.ClearHalt(config_.outEndpoint);
    if (config_.feedbackEndpoint != 0) transport_.ClearHalt(config_.feedbackEndpoint);
    relocks_.fetch_add(1);
    consecutiveTransportErrors_ = 0;
}

void StreamEngine::ThreadMain() {
    // 实时优先级（无权限时忽略失败）。
    // 注意：不要改用 SCHED_FIFO——实测它会把喂数据的 Kotlin 写线程挤到饿死，
    // 结果是所有格式都欠载掉帧（回退前的现象）。
    setpriority(PRIO_PROCESS, 0, -19);
    lastReapNs_ = NowNs();
    while (true) {
        bool reaped = false;
        while (true) {
            IsoUrb* done = nullptr;
            const int result = transport_.Reap(&done);
            if (result == 1 && done != nullptr) {
                if (done->owner == this) {
                    done->inFlight = false;
                    HandleCompleted(done);
                    reaped = true;
                    lastReapNs_ = NowNs();
                } else {
                    // 同一 fd 上残留的别的引擎的 URB：绝不能当成本引擎的处理，
                    // 否则会重复提交、计数错乱（曾表现为「已完成 > 已提交」）。
                    foreignUrbs_.fetch_add(1);
                }
                continue;
            }
            if (result < 0) NoteTransportError(transport_.LastReapErrno());
            break;
        }

        const bool stopping = stopRequested_.load();
        const bool failed = state_.load() == kStateFailed;
        if (!stopping && !failed) {
            const uint64_t now = NowNs();
            if (pending_.load() > 0 && now - lastReapNs_ > kStuckTimeoutNs &&
                now - lastRecoverNs_ > kRecoverCooldownNs) {
                // 自愈：在飞 URB 卡死（流已经断了）时才重新初始化数据流。
                // 平时零星的包错误绝不触发：重新初始化会丢帧并产生「滋」的一声，
                // 代价远大于它能修好的东西。
                lastRecoverNs_ = now;
                RelockStream();
                stuckRecoveries_.fetch_add(1);
            }
            for (IsoUrb* holder : dataUrbs_) {
                if (holder->inFlight) continue;
                FillDataUrb(holder);
                SubmitUrb(holder);
            }
            for (IsoUrb* holder : feedbackUrbs_) {
                if (holder->inFlight) continue;
                SubmitUrb(holder);
            }
        }

        if (stopping || failed) {
            if (pending_.load() == 0) break;
            const uint64_t deadline = stopping ? stopDeadlineNs_ : failedDeadlineNs_;
            if (deadline != 0 && NowNs() > deadline) {
                urbsTimedOut_ = pending_.load();
                break;
            }
        }

        if (!reaped) {
            // URB 以 8 ms 为粒度排队，1 ms 轮询足够；200 µs 会让 CPU 长期高唤醒（发热）。
            // 不要改成 poll 等待完成事件：usbfs 的 fd 常驻可读会让线程空转，
            // 把喂数据的写线程挤掉，表现就是全格式卡碟。
            struct timespec nap = {0, 1000000};
            nanosleep(&nap, nullptr);
        }
    }
}

void StreamEngine::ReadStats(int64_t* out) const {
    if (out == nullptr) return;
    const uint64_t now = NowNs();
    const uint64_t lastFeedback = feedback_.LastValidNs();
    out[kStatFramesWritten] = framesWritten_.load();
    out[kStatFramesDelivered] = framesDelivered_.load();
    out[kStatFramesLost] = framesLost_.load();
    out[kStatUrbsSubmitted] = urbsSubmitted_.load();
    out[kStatUrbsCompleted] = urbsCompleted_.load();
    out[kStatUrbErrors] = urbErrors_.load();
    out[kStatUrbTimeouts] = urbsTimedOut_;
    out[kStatTransportErrors] = transportErrors_.load();
    out[kStatRingLevelFrames] = ring_.LevelFrames();
    out[kStatRingCapacityFrames] = ring_.CapacityFrames();
    out[kStatFeedbackPackets] = feedback_.Packets();
    out[kStatFeedbackValid] = feedback_.ValidCount();
    out[kStatFeedbackRateQ16] = static_cast<int64_t>(feedback_.RateHz()) << 16;
    out[kStatFeedbackStaleMs] =
        lastFeedback == 0 ? -1 : static_cast<int64_t>((now - lastFeedback) / 1000000ull);
    out[kStatLastErrno] = lastErrno_.load();
    out[kStatState] = state_.load();
    out[kStatUnderrunFrames] = underrunFrames_.load();
    out[kStatPacketErrorFrames] = packetErrorFrames_.load();
    out[kStatHaltRecoveries] = haltRecoveries_.load();
    out[kStatStuckRecoveries] = stuckRecoveries_.load();
    out[kStatForeignUrbs] = foreignUrbs_.load();
    out[kStatRelocks] = relocks_.load();
    out[kStatSubmitFailures] = submitFailures_.load();
}

}  // namespace usbdirect
