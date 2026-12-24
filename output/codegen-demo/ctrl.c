#include "ctrl.h"

void init(State *state) {
  (void)state;
  state->x_hold_i = 0.25; /* hold_i */
}

void step(State *state, const In *in, Out *out) {
  (void)state; (void)in; (void)out;
  /* ---- 局部信号与临时变量（全部静态分配、零初始化） ---- */
  double sig_err_y = 0.0;
  double sig_integ_y = 0.0;

  /* ---- 组合块（拓扑序，每拍求值） ---- */
  /* block: err (Compute) */
  sig_err_y = ((double)((in->r) - (in->y)));
  /* block: integ (Compute) */
  sig_integ_y = ((double)((state->x_hold_i) + (((double)((0.5) * (sig_err_y))))));

  /* ---- 1/z 次态（在任何状态写回之前求值） ---- */
  double next_x_hold_i = ((double)(sig_integ_y)); /* hold_i */

  /* ---- 1/z 写回（按采样倍率门控） ---- */
  state->x_hold_i = next_x_hold_i;

  /* ---- 输出端口 ---- */
  out->u = ((double)(sig_integ_y));
}
