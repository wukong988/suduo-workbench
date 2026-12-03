import {
  PointerSensor,
  TouchSensor,
  useSensor,
  useSensors,
  type PointerSensorOptions,
  type SensorDescriptor,
  type SensorOptions,
  type TouchSensorOptions,
} from "@dnd-kit/core";

/**
 * 鼠标 / 触控板 / 笔的指针传感器：跳过 touch 指针，把手指拖拽交给 TouchSensor（按住 250ms 再拖），
 * 避免触屏轻扫滚动被 PointerSensor 的 5px 阈值抢走。
 */
export class NonTouchPointerSensor extends PointerSensor {
  static override activators = [
    {
      eventName: "onPointerDown" as const,
      handler: ({ nativeEvent: event }: { nativeEvent: PointerEvent }, { onActivation }: PointerSensorOptions) => {
        if (!event.isPrimary || event.button !== 0 || event.pointerType === "touch") {
          return false;
        }
        onActivation?.({ event });
        return true;
      },
    },
  ];
}

/** 鼠标 / 触控板按住移动 5 像素才算拖（只是点一下照常打开 / 折叠）；放模块级免得每次渲染重建监听。 */
export const POINTER_SENSOR_OPTIONS: PointerSensorOptions = { activationConstraint: { distance: 5 } };

/** 触屏按住 250ms（容差 5 像素）才开始拖，轻扫仍是滚动。 */
export const TOUCH_SENSOR_OPTIONS: TouchSensorOptions = { activationConstraint: { delay: 250, tolerance: 5 } };

/** 看板与会话列表共用的拖拽传感器组合：桌面指针 + 触屏长按 250ms。 */
export function useDragSensors(): SensorDescriptor<SensorOptions>[] {
  return useSensors(
    useSensor(NonTouchPointerSensor, POINTER_SENSOR_OPTIONS),
    useSensor(TouchSensor, TOUCH_SENSOR_OPTIONS),
  );
}
