import ReactDOM from "react-dom/client";
import App from "./App";
import { QuickApp } from "./QuickApp";
import "./styles.css";

// The same page serves the main window and the quick search window (#quick).
const quick = location.hash === "#quick";
ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(quick ? <QuickApp /> : <App />);
