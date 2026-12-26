import { createRoot } from "react-dom/client";
import App from "./App";
import { ConfirmProvider } from "./components/Dialog";
import { ThemeProvider } from "./useTheme";
import "./styles.css";
createRoot(document.getElementById("root")!).render(
  <ConfirmProvider>
    <ThemeProvider>
      <App />
    </ThemeProvider>
  </ConfirmProvider>,
);
