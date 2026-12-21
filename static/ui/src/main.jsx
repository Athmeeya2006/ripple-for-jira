import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { view } from '@forge/bridge';
import '@atlaskit/css-reset';
import './styles.css';
import { setLocale } from './format';
import { Skeleton, ErrorState } from './components/ui';
import IssueContextView from './views/IssueContextView';
import ImpactMapView from './views/ImpactMapView';
import ProjectPage from './views/ProjectPage';
import GlobalPage from './views/GlobalPage';
import AdminPage from './views/AdminPage';
import GadgetView, { GadgetEdit } from './views/GadgetView';

class Boundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }
  static getDerivedStateFromError(error) {
    return { error };
  }
  render() {
    if (this.state.error) return <div style={{ padding: 16 }}><ErrorState title="Ripple hit a problem" error={{ message: 'Reload the page to try again.' }} /></div>;
    return this.props.children;
  }
}

function PreviewModalHost() {
  // Only used by the local preview, where there is no Jira to open a modal.
  const [modal, setModal] = useState(null);
  useEffect(() => {
    const open = (e) => setModal(e.detail);
    const close = () => setModal(null);
    window.addEventListener('ripple-preview-modal', open);
    window.addEventListener('ripple-preview-close', close);
    return () => {
      window.removeEventListener('ripple-preview-modal', open);
      window.removeEventListener('ripple-preview-close', close);
    };
  }, []);
  if (!modal) return null;
  return (
    <div className="r-preview-overlay" onClick={() => setModal(null)}>
      <div className="r-preview-modal" onClick={(e) => e.stopPropagation()}>
        <ImpactMapView issueKey={modal.context.issueKey} initialShift={modal.context.shiftDays || 5} onClose={() => setModal(null)} />
      </div>
    </div>
  );
}

function App() {
  const [context, setContext] = useState(null);
  const [failed, setFailed] = useState(null);
  useEffect(() => {
    (async () => {
      try {
        await view.theme.enable();
      } catch (e) {
        console.warn('Ripple: theme not enabled', e?.message);
      }
      try {
        const ctx = await view.getContext();
        setLocale(ctx.locale);
        setContext(ctx);
      } catch (e) {
        console.error('Ripple: could not read the Jira context', e?.message);
        setFailed({ message: 'Ripple could not start in this Jira page. Reload the page to try again.' });
      }
    })();
  }, []);
  if (failed) return <div style={{ padding: 16 }}><ErrorState error={failed} onRetry={() => window.location.reload()} /></div>;
  if (!context) return <div style={{ padding: 16 }}><Skeleton lines={4} /></div>;
  const ext = context.extension || {};
  let screen;
  if (ext.modal?.view === 'impact') screen = <ImpactMapView issueKey={ext.modal.issueKey} initialShift={ext.modal.shiftDays || 5} />;
  else if (ext.type === 'jira:issueContext') screen = <IssueContextView context={context} />;
  else if (ext.type === 'jira:projectPage') screen = <ProjectPage context={context} />;
  else if (ext.type === 'jira:globalPage') screen = <GlobalPage context={context} />;
  else if (ext.type === 'jira:adminPage') screen = <AdminPage context={context} />;
  else if (ext.type === 'jira:dashboardGadget') screen = ext.entryPoint === 'edit' ? <GadgetEdit context={context} /> : <GadgetView context={context} />;
  else screen = <ProjectPage context={context} />;
  return (
    <Boundary>
      {screen}
      {import.meta.env.MODE === 'preview' && <PreviewModalHost />}
    </Boundary>
  );
}

createRoot(document.getElementById('root')).render(<App />);
