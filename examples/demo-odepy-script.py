#pragma overflow wrap

def control(u: float64, k: const float64, mask: const int32, sh: const int32) -> (y: float64, flags: int32):
    e: float64 = u - k
    acc: float64 = 0.0
    if e > 1.0:
        acc = e // 0.5
    elif e < -1.0:
        acc = e % 0.5
    else:
        acc = e * 2.0
    for i in range(3):
        acc = acc + 0.25 * float64(i)
    q: int32 = int32(clamp(acc, -8.0, 8.0))
    flags = ((q & mask) ^ int32(3)) | (q << sh)
    y = clamp(acc + sqrt(float64(4.0)), -10.0, 10.0)
    return y, flags