// JNI 入口：Kotlin 侧 com.entropyplayer.desktop.UsbDirect 调用。
#include <jni.h>

#include <cstring>

#include "stats.h"
#include "stream_engine.h"

using usbdirect::StreamConfig;
using usbdirect::StreamEngine;

namespace {

StreamEngine* FromHandle(jlong handle) {
    return reinterpret_cast<StreamEngine*>(static_cast<intptr_t>(handle));
}

}  // namespace

extern "C" {

JNIEXPORT jint JNICALL Java_com_entropyplayer_desktop_UsbDirect_nativeBusSpeed(JNIEnv*, jclass, jint fd) {
    usbdirect::UsbdevfsTransport transport;
    if (!transport.Open(fd)) return 0;
    return transport.Speed();
}

JNIEXPORT jlong JNICALL Java_com_entropyplayer_desktop_UsbDirect_nativeCreate(
    JNIEnv*, jclass, jint fd, jint outEndpoint, jint feedbackEndpoint, jint rateHz, jint frameBytes,
    jint channels, jint sampleBytes, jint dsdMode, jint maxPacketBytes, jint packetsPerUrb, jint urbCount,
    jint ringFrames, jint feedbackPacketBytes, jint feedbackIntervalUs, jint serviceIntervalUs,
    jint interfaceNumber, jint altSetting) {
    StreamConfig config;
    config.fd = fd;
    config.outEndpoint = static_cast<uint8_t>(outEndpoint & 0xFF);
    config.feedbackEndpoint = static_cast<uint8_t>(feedbackEndpoint & 0xFF);
    config.rateHz = static_cast<uint32_t>(rateHz);
    config.frameBytes = static_cast<uint32_t>(frameBytes);
    config.channels = static_cast<uint32_t>(channels > 0 ? channels : 2);
    config.sampleBytes = static_cast<uint32_t>(sampleBytes >= 1 ? sampleBytes : 3);
    config.dsdMode = static_cast<uint32_t>(dsdMode < 0 ? 0 : dsdMode);
    config.maxPacketBytes = static_cast<uint32_t>(maxPacketBytes);
    config.packetsPerUrb = static_cast<uint32_t>(packetsPerUrb);
    config.urbCount = static_cast<uint32_t>(urbCount);
    config.ringFrames = static_cast<uint32_t>(ringFrames);
    config.feedbackPacketBytes = static_cast<uint32_t>(feedbackPacketBytes);
    config.feedbackIntervalUs = static_cast<uint32_t>(feedbackIntervalUs);
    config.serviceIntervalUs = static_cast<uint32_t>(serviceIntervalUs);
    config.interfaceNumber = static_cast<uint8_t>(interfaceNumber & 0xFF);
    config.altSetting = static_cast<uint8_t>(altSetting & 0xFF);
    StreamEngine* engine = StreamEngine::Create(config);
    return static_cast<jlong>(reinterpret_cast<intptr_t>(engine));
}

JNIEXPORT jboolean JNICALL Java_com_entropyplayer_desktop_UsbDirect_nativeStart(JNIEnv*, jclass,
                                                                               jlong handle) {
    StreamEngine* engine = FromHandle(handle);
    if (engine == nullptr) return JNI_FALSE;
    return engine->Start() ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT jint JNICALL Java_com_entropyplayer_desktop_UsbDirect_nativeWrite(JNIEnv* env, jclass,
                                                                           jlong handle,
                                                                           jobject directBuffer,
                                                                           jint offset, jint size) {
    StreamEngine* engine = FromHandle(handle);
    if (engine == nullptr) return -1;
    if (directBuffer == nullptr || size <= 0 || offset < 0) return -1;
    uint8_t* address = static_cast<uint8_t*>(env->GetDirectBufferAddress(directBuffer));
    const jlong capacity = env->GetDirectBufferCapacity(directBuffer);
    if (address == nullptr || capacity <= 0) return -1;
    if (static_cast<jlong>(offset) + static_cast<jlong>(size) > capacity) return -1;
    return engine->Write(address + offset, size);
}

JNIEXPORT void JNICALL Java_com_entropyplayer_desktop_UsbDirect_nativeSetRunning(JNIEnv*, jclass,
                                                                                jlong handle,
                                                                                jboolean running) {
    StreamEngine* engine = FromHandle(handle);
    if (engine != nullptr) engine->SetRunning(running == JNI_TRUE);
}

JNIEXPORT void JNICALL Java_com_entropyplayer_desktop_UsbDirect_nativeMarkEndOfStream(JNIEnv*, jclass,
                                                                                     jlong handle) {
    StreamEngine* engine = FromHandle(handle);
    if (engine != nullptr) engine->MarkEndOfStream();
}

JNIEXPORT jboolean JNICALL Java_com_entropyplayer_desktop_UsbDirect_nativeStop(JNIEnv*, jclass,
                                                                              jlong handle,
                                                                              jint timeoutMs) {
    StreamEngine* engine = FromHandle(handle);
    if (engine == nullptr) return JNI_FALSE;
    return engine->Stop(timeoutMs) ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT void JNICALL Java_com_entropyplayer_desktop_UsbDirect_nativeDestroy(JNIEnv*, jclass,
                                                                             jlong handle) {
    StreamEngine* engine = FromHandle(handle);
    if (engine == nullptr) return;
    // 仍有 URB 留在内核时不能 delete：内核完成 URB 会写回用户态 URB 与缓冲，
    // 提前释放会造成堆破坏。此时故意泄漏（fd 关闭后内核会自行回收）。
    if (engine->Destroy()) delete engine;
}

JNIEXPORT void JNICALL Java_com_entropyplayer_desktop_UsbDirect_nativeReadStats(JNIEnv* env, jclass,
                                                                              jlong handle,
                                                                              jlongArray out) {
    StreamEngine* engine = FromHandle(handle);
    if (engine == nullptr || out == nullptr) return;
    const jsize length = env->GetArrayLength(out);
    if (length < usbdirect::kStatCount) return;
    int64_t values[usbdirect::kStatCount] = {0};
    engine->ReadStats(values);
    env->SetLongArrayRegion(out, 0, usbdirect::kStatCount, reinterpret_cast<const jlong*>(values));
}

}  // extern "C"
