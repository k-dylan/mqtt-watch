import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

type BackendState = "checking" | "ready" | "unavailable";

const backendLabel: Record<BackendState, string> = {
  checking: "正在检查后端…",
  ready: "Tauri 后端已就绪",
  unavailable: "请在 Tauri 窗口中运行",
};

export default function App() {
  const [backend, setBackend] = useState<BackendState>("checking");

  useEffect(() => {
    let active = true;

    invoke<string>("ping")
      .then(() => {
        if (active) setBackend("ready");
      })
      .catch(() => {
        if (active) setBackend("unavailable");
      });

    return () => {
      active = false;
    };
  }, []);

  return (
    <main className="shell">
      <section className="intro">
        <div className="brand-row">
          <span className="brand-mark" aria-hidden="true">
            MW
          </span>
          <span className="brand-name">MQTT Watch</span>
        </div>
        <p className="eyebrow">首版项目骨架</p>
        <h1>一屏观察多个 MQTT 服务</h1>
        <p className="lede">
          连接、订阅、分类筛选与报文详情将在实施阶段完成。
        </p>
        <div className={`status status--${backend}`} role="status">
          <span className="status-dot" aria-hidden="true" />
          {backendLabel[backend]}
        </div>
      </section>
    </main>
  );
}
